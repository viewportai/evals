"""Langfuse observations to trajectories. Same mapping as ts/src/import/langfuse.ts: ``GENERATION`` is a model call,
``TOOL`` a tool call, ``AGENT`` an agent; other types only shape the tree. Langfuse usage buckets are exclusive, so
cache reads and writes are added back into ``input_tokens``."""

from __future__ import annotations

from typing import TYPE_CHECKING

from ..otel import SpanRecord
from ._common import (
    ImportedTrace,
    Json,
    TraceRoot,
    agent_attributes,
    arr,
    io_value,
    list_or,
    model_attributes,
    num,
    obj,
    parse_timestamp,
    roots_of,
    str_,
    tool_attributes,
    traces_from_spans,
)

if TYPE_CHECKING:
    from collections.abc import Sequence
from typing import TypedDict

_CACHE_READ = ("input_cached_tokens", "cache_read_input_tokens", "input_cache_read")
_CACHE_WRITE = ("cache_creation_input_tokens", "input_cache_creation", "input_cache_write")
_REASONING = ("output_reasoning_tokens", "output_reasoning")


def _first_num(o: Json, keys: Sequence[str]) -> float | None:
    for k in keys:
        n = num(o.get(k))
        if n is not None:
            return n
    return None


def is_langfuse(v: object) -> bool:
    o = obj(v)
    if isinstance(o.get("observations"), list):
        return True
    items = list_or(v, "data")
    if not items:
        return False
    first = obj(items[0])
    return isinstance(first.get("observations"), list) or (
        isinstance(first.get("traceId"), str) and isinstance(first.get("type"), str)
    )


def _collect(doc: object) -> tuple[list[Json], dict[str, TraceRoot]]:
    observations: list[Json] = []
    traces: dict[str, TraceRoot] = {}

    def from_trace(t: Json) -> None:
        tid = str_(t.get("id"))
        observations.extend({"traceId": tid, **obj(o)} for o in arr(t.get("observations")))
        if tid is not None and ("input" in t or "output" in t):
            traces[tid] = TraceRoot(input=t.get("input"), output=t.get("output"))

    o = obj(doc)
    items = list_or(doc, "data")
    if not isinstance(doc, list) and not isinstance(o.get("data"), list):
        from_trace(o)
    else:
        for item in (obj(x) for x in items):
            if isinstance(item.get("observations"), list):
                from_trace(item)
            else:
                observations.append(item)
    return observations, traces


class _Usage(TypedDict):
    input: float | None
    output: float | None
    cache_read: float | None
    cache_write: float | None
    reasoning: float | None


def _usage(o: Json) -> _Usage:
    u = obj(o.get("usageDetails") if o.get("usageDetails") is not None else o.get("usage"))
    cache_read = _first_num(u, _CACHE_READ)
    cache_write = _first_num(u, _CACHE_WRITE)
    uncached = num(u.get("input"))
    total = (
        None
        if uncached is None and cache_read is None and cache_write is None
        else (uncached or 0) + (cache_read or 0) + (cache_write or 0)
    )
    return {
        "input": total,
        "output": num(u.get("output")),
        "cache_read": cache_read,
        "cache_write": cache_write,
        "reasoning": _first_num(u, _REASONING),
    }


def _cost(o: Json) -> float | None:
    for v in (o.get("totalCost"), obj(o.get("costDetails")).get("total"), o.get("calculatedTotalCost")):
        n = num(v)
        if n is not None:
            return n
    return None


def _span(o: Json) -> SpanRecord | None:
    kind = (str_(o.get("type")) or "").upper()
    oid, trace_id = str_(o.get("id")), str_(o.get("traceId"))
    if oid is None or trace_id is None:
        return None
    start = parse_timestamp(o.get("startTime"))
    start = 0 if start is None else start
    end = parse_timestamp(o.get("endTime"))
    name = str_(o.get("name")) or kind.lower()
    attributes: Json = {}
    if kind == "GENERATION":
        attributes = model_attributes(model=str_(o.get("model")), **_usage(o), cost_usd=_cost(o))
    elif kind == "TOOL":
        attributes = tool_attributes(name, io_value(o.get("input")), io_value(o.get("output")))
    elif kind == "AGENT":
        attributes = agent_attributes(name)
    failed = str_(o.get("level")) == "ERROR"
    return SpanRecord(
        span_id=oid,
        trace_id=trace_id,
        parent_id=str_(o.get("parentObservationId")) or None,
        name=name,
        attributes=attributes,
        start_ms=start,
        end_ms=start if end is None else end,
        error=(str_(o.get("statusMessage")) or "") if failed else None,
    )


def langfuse_traces(doc: object) -> list[ImportedTrace]:
    """Langfuse observations to imported traces, one per trace id in first-seen order."""
    observations, traces = _collect(doc)
    spans = [s for s in (_span(o) for o in observations) if s is not None]
    roots = dict(traces)

    def start(o: Json) -> float:
        t = parse_timestamp(o.get("startTime"))
        return 0 if t is None else t

    keyed = [o for o in observations if str_(o.get("traceId")) is not None and str_(o.get("id")) is not None]
    for trace_id, o in roots_of(
        keyed, lambda o: str_(o.get("traceId")) or "", lambda o: not str_(o.get("parentObservationId")), start
    ).items():
        t = roots.get(trace_id, TraceRoot())
        end = parse_timestamp(o.get("endTime"))
        roots[trace_id] = TraceRoot(
            input=o.get("input") if t.input is None else t.input,
            output=o.get("output") if t.output is None else t.output,
            start_ms=start(o),
            end_ms=start(o) if end is None else end,
        )
    return traces_from_spans("langfuse", spans, roots)
