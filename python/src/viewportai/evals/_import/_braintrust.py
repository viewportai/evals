"""Braintrust project log spans to trajectories. Same mapping as ts/src/import/braintrust.ts: ``span_attributes.type``
``llm`` is a model call and ``tool`` a tool call; a span id seen twice keeps its last row; times are Unix seconds."""

from __future__ import annotations

import math
from typing import Any

from viewportai.core import stable_json

from ..otel import SpanRecord
from ._common import (
    ImportedTrace,
    Json,
    TraceRoot,
    arr,
    model_attributes,
    num,
    obj,
    roots_of,
    str_,
    tool_attributes,
    traces_from_spans,
)


def _is_span(v: object) -> bool:
    o = obj(v)
    return isinstance(o.get("span_id"), str) and (isinstance(o.get("root_span_id"), str) or "span_attributes" in o)


def _items(v: object) -> list[Any] | None:
    whole = arr(v)
    if isinstance(v, list):
        return whole
    o = obj(v)
    for k in ("data", "events"):
        if isinstance(o.get(k), list):
            return arr(o[k])
    return None


def is_braintrust(v: object) -> bool:
    items = _items(v) or []
    return bool(items) and _is_span(items[0])


def _collect(doc: object) -> list[Json]:
    by_span: dict[str, Json] = {}
    for item in (obj(x) for x in (_items(doc) or [])):
        sid = str_(item.get("span_id"))
        if sid is not None:
            by_span[sid] = item  # dicts keep first insertion order; the last row wins
    return list(by_span.values())


def _parent(s: Json) -> str | None:
    parents = arr(s.get("span_parents"))
    return str_(parents[0]) if parents else None


def _trace(s: Json) -> str:
    return str_(s.get("root_span_id")) or str_(s.get("span_id")) or ""


def _ms(v: object) -> float | None:
    n = num(v)
    return None if n is None else math.floor(n * 1e6 + 0.5) / 1e3


def _error_message(e: object) -> str | None:
    if e is None or e == "":
        return None
    if isinstance(e, str):
        return e
    m = obj(e).get("message")
    return m if isinstance(m, str) else stable_json(e)


def _span(s: Json) -> SpanRecord:
    attrs = obj(s.get("span_attributes"))
    kind = str_(attrs.get("type")) or ""
    metrics = obj(s.get("metrics"))
    meta = obj(s.get("metadata"))
    start = _ms(metrics.get("start"))
    start = 0 if start is None else start
    end = _ms(metrics.get("end"))
    name = str_(attrs.get("name")) or kind
    attributes: Json = {}
    if kind == "llm":
        attributes = model_attributes(
            model=str_(meta.get("model")),
            provider=str_(meta.get("provider")),
            input=num(metrics.get("prompt_tokens")),
            output=num(metrics.get("completion_tokens")),
            cache_read=num(metrics.get("prompt_cached_tokens")),
            cache_write=num(metrics.get("prompt_cache_creation_tokens")),
            reasoning=num(metrics.get("completion_reasoning_tokens")),
        )
    elif kind == "tool":
        attributes = tool_attributes(name, s.get("input"), s.get("output"))
    return SpanRecord(
        span_id=str_(s.get("span_id")) or "",
        trace_id=_trace(s),
        parent_id=_parent(s),
        name=name,
        attributes=attributes,
        start_ms=start,
        end_ms=start if end is None else end,
        error=_error_message(s.get("error")),
    )


def braintrust_traces(doc: object) -> list[ImportedTrace]:
    """Braintrust spans to imported traces, one per ``root_span_id`` in first-seen order."""
    rows = _collect(doc)

    def start(s: Json) -> float:
        t = _ms(obj(s.get("metrics")).get("start"))
        return 0 if t is None else t

    roots: dict[str, TraceRoot] = {}
    for trace_id, s in roots_of(rows, _trace, lambda s: _parent(s) is None, start).items():
        end = _ms(obj(s.get("metrics")).get("end"))
        roots[trace_id] = TraceRoot(
            input=s.get("input"), output=s.get("output"), start_ms=start(s), end_ms=start(s) if end is None else end
        )
    return traces_from_spans("braintrust", [_span(s) for s in rows], roots)
