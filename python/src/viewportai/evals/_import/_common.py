"""Shared pieces of the trace importers: timestamps, vendor IO values, the prompt and output a trace carries, and the
step from spans to imported traces. Same code as ts/src/import/common.ts; the rules are pinned by
spec/conformance/import."""

from __future__ import annotations

import calendar
import json
import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypedDict, TypeVar

from viewportai.core import TRAJECTORY_SCHEMA_URL, iso_timestamp

from ..otel import SpanRecord, trajectories_from_spans

Json = dict[str, Any]
TraceFormat = Literal["trajectory", "segments", "records", "otlp", "langfuse", "langsmith", "braintrust"]

SOURCE_KEY = "viewport.evals.import.source"
TRACE_KEY = "viewport.evals.import.trace_id"


class ImportedTrace(TypedDict):
    """One production trace as a trajectory v1: ``input`` and ``output`` set when the trace has them."""

    id: NotRequired[str]
    format: TraceFormat
    trajectory: dict[str, Any]


MAX_IMPORT_DEPTH = 128
"""How deep imported JSON may nest. Real traces stay far below it; past it the converters would overflow the stack."""

# A string (to its closing quote, or to the end when unterminated, as a torn line is) or one bracket.
_STRUCTURE = re.compile(r'"(?:[^"\\]|\\[\s\S]?)*(?:"|\Z)|[\[\]{}]')


def json_depth(text: str) -> int:
    """The deepest nesting of objects and arrays in JSON text (strings skipped), counted without parsing so a hostile
    document cannot overflow the stack first. Stops counting once past ``MAX_IMPORT_DEPTH``."""
    depth = deepest = 0
    for m in _STRUCTURE.finditer(text):
        c = m.group()
        if c in "[{":
            depth += 1
            if depth > deepest:
                deepest = depth
                if deepest > MAX_IMPORT_DEPTH:
                    break
        elif c in "]}":
            depth -= 1
    return deepest


def obj(v: object) -> Json:
    return dict(v) if isinstance(v, Mapping) else {}  # pyright: ignore[reportUnknownArgumentType]


def arr(v: object) -> list[Any]:
    return list(v) if isinstance(v, list) else []  # pyright: ignore[reportUnknownArgumentType]


def list_or(v: object, key: str) -> list[Any]:
    """``v`` when it is a list, else the list under ``key`` of ``v`` (or an empty list)."""
    whole = arr(v)
    return whole if isinstance(v, list) else arr(obj(v).get(key))


def str_(v: object) -> str | None:
    if isinstance(v, str):
        return v
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return _number_text(v)
    return None


def _number_text(v: float) -> str:
    return str(int(v)) if isinstance(v, float) and v.is_integer() and abs(v) < 1e21 else str(v)


_NUMERIC = re.compile(r"^-?\d+(\.\d+)?([eE][-+]?\d+)?$")


def num(v: object) -> float | None:
    """A finite number from a number or a numeric string (vendors send decimals as strings), else None."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return v if math.isfinite(v) else None
    if isinstance(v, str) and _NUMERIC.match(v.strip()):
        n = float(v.strip())
        return int(n) if n.is_integer() and "." not in v and "e" not in v.lower() else n
    return None


_RFC3339 = re.compile(r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:?\d{2})?$")


def parse_timestamp(v: object) -> float | None:
    """Epoch milliseconds of an RFC 3339 timestamp, keeping sub-millisecond digits (LangSmith writes microseconds). A
    timestamp without a zone is UTC. None when it is not a timestamp."""
    if not isinstance(v, str):
        return None
    m = _RFC3339.match(v.strip())
    if not m:
        return None
    y, mo, d, h, mi, s, frac, zone = m.groups()
    ms: float = calendar.timegm((int(y), int(mo), int(d), int(h), int(mi), int(s), 0, 0, 0)) * 1000
    if frac:
        ms += float(f"0.{frac}") * 1000
    if zone and zone not in ("Z", "z"):
        sign = -1 if zone[0] == "-" else 1
        digits = zone[1:].replace(":", "")
        ms -= sign * (int(digits[:2]) * 60 + int(digits[2:])) * 60_000
    return ms


def io_value(v: object) -> object:
    """A vendor IO value: strings that hold a JSON object, array or string are parsed (Langfuse returns IO as raw
    strings); anything else is kept as it is."""
    if not isinstance(v, str):
        return v
    t = v.strip()
    if not t.startswith(("{", "[", '"')):
        return v
    try:
        return json.loads(t)
    except ValueError:
        return v


def _text_of(content: object) -> str | None:
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for p in arr(content):
        if isinstance(p, str):
            parts.append(p)
        elif obj(p).get("type") == "text" and isinstance(obj(p).get("text"), str):
            parts.append(obj(p)["text"])
    return "\n".join(parts) if parts else None


_USER_ROLES = frozenset({"user", "human"})
_PROMPT_KEYS = ("input", "question", "query", "prompt", "message")


def _role_of(m: Json) -> str | None:
    if obj(m.get("kwargs")):
        ids = arr(m.get("id"))
        cls = str_(ids[-1]) if ids else None
        cls = cls or ""
        return "user" if cls == "HumanMessage" else "assistant" if cls == "AIMessage" else cls
    return str_(m.get("role")) or str_(m.get("type"))


def _content_of(m: Json) -> object:
    kwargs = obj(m.get("kwargs"))
    return kwargs.get("content") if kwargs else m.get("content")


def prompt_of(input: object) -> str | None:
    """The user's prompt in a trace input: a string; the last user message of a ``messages`` list (a list of lists
    reads its first list); or the string under ``input``, ``question``, ``query``, ``prompt`` or ``message``."""
    v = io_value(input)
    if isinstance(v, str):
        return v
    listed = list_or(v, "messages")
    inner = arr(listed[0]) if listed else []
    if listed and isinstance(listed[0], list):
        listed = inner
    for m in reversed([obj(x) for x in listed]):
        if (_role_of(m) or "") in _USER_ROLES:
            text = _text_of(_content_of(m))
            if text is not None:
                return text
    for k in _PROMPT_KEYS:
        s = obj(v).get(k)
        if isinstance(s, str):
            return s
    return None


def output_of(output: object) -> object:
    """The answer in a trace output: ``{"output": x}`` reads ``x``; a ``messages`` list reads the last message's text;
    a message (``{role, content}`` or a serialized LangChain message) reads its text; anything else is kept."""
    v: object = io_value(output)
    o = obj(v)
    if o and len(o) == 1 and "output" in o:
        v = io_value(o["output"])
    listed = arr(obj(v).get("messages"))
    if listed:
        v = listed[-1]
    m = obj(v)
    if m and (("role" in m and "content" in m) or "kwargs" in m):
        text = _text_of(_content_of(m))
        if text is not None:
            return text
    return v


@dataclass(frozen=True, slots=True)
class TraceRoot:
    input: object = None
    output: object = None
    start_ms: float | None = None
    end_ms: float | None = None


def traces_from_spans(
    fmt: TraceFormat, spans: Sequence[SpanRecord], roots: Mapping[str, TraceRoot]
) -> list[ImportedTrace]:
    """Spans to imported traces, one per trace id in first-seen order (see the TypeScript twin)."""
    seen = list(dict.fromkeys(s.trace_id for s in spans))
    built = dict(trajectories_from_spans(spans))
    out: list[ImportedTrace] = []
    for trace_id in seen:
        root = roots.get(trace_id, TraceRoot())
        t = built.get(trace_id) or {"$schema": TRAJECTORY_SCHEMA_URL, "events": []}
        trajectory: dict[str, Any] = {**t, "id": trace_id}
        if root.start_ms is not None:
            end = root.end_ms if root.end_ms is not None else root.start_ms
            trajectory["started_at"] = iso_timestamp(root.start_ms)
            trajectory["latency_ms"] = max(0, math.floor(end - root.start_ms + 0.5))
        if root.input is not None:
            trajectory["input"] = io_value(root.input)
        answer = None if root.output is None else output_of(root.output)
        if answer is not None:
            trajectory["output"] = answer
        trajectory["attributes"] = {SOURCE_KEY: fmt, TRACE_KEY: trace_id}
        out.append({"id": trace_id, "format": fmt, "trajectory": trajectory})
    return out


T = TypeVar("T")


def roots_of(
    records: Sequence[T],
    trace_of: Callable[[T], str],
    is_root: Callable[[T], bool],
    start_of: Callable[[T], float],
) -> dict[str, T]:
    """The root of each trace: the earliest-starting record without a parent (first in input order on a tie)."""
    out: dict[str, T] = {}
    for r in records:
        if not is_root(r):
            continue
        prev = out.get(trace_of(r))
        if prev is None or start_of(r) < start_of(prev):
            out[trace_of(r)] = r
    return out


def model_attributes(
    *,
    model: str | None = None,
    provider: str | None = None,
    input: float | None = None,
    output: float | None = None,
    cache_read: float | None = None,
    cache_write: float | None = None,
    reasoning: float | None = None,
    cost_usd: float | None = None,
) -> Json:
    out: Json = {"gen_ai.operation.name": "chat"}
    for k, v in (
        ("gen_ai.request.model", model),
        ("gen_ai.provider.name", provider),
        ("gen_ai.usage.input_tokens", input),
        ("gen_ai.usage.output_tokens", output),
        ("gen_ai.usage.cache_read.input_tokens", cache_read),
        ("gen_ai.usage.cache_write.input_tokens", cache_write),
        ("gen_ai.usage.reasoning.output_tokens", reasoning),
        ("viewport.usage.cost_usd", cost_usd),
    ):
        if v is not None:
            out[k] = v
    return out


_ABSENT: Any = object()


def tool_attributes(name: str, args: object, result: object = _ABSENT, call_id: str | None = None) -> Json:
    """Tool span attributes. Arguments and results stay JSON values; a missing or null result reads as no result."""
    out: Json = {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": name,
        "gen_ai.tool.call.arguments": {} if args is None else args,
    }
    if result is not _ABSENT and result is not None:
        out["gen_ai.tool.call.result"] = result
    if call_id is not None:
        out["gen_ai.tool.call.id"] = call_id
    return out


def agent_attributes(name: str) -> Json:
    return {"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": name}
