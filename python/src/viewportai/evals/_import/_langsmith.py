"""LangSmith runs to trajectories. Same mapping as ts/src/import/langsmith.ts: ``run_type`` ``llm`` is a model call
and ``tool`` a tool call (any case); chains only shape the tree."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from ..otel import SpanRecord
from ._common import (
    ImportedTrace,
    Json,
    TraceRoot,
    arr,
    io_value,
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


def _items(v: object) -> list[Any] | None:
    whole = arr(v)
    if isinstance(v, list):
        return whole
    o = obj(v)
    for k in ("runs", "items"):
        if isinstance(o.get(k), list):
            return arr(o[k])
    return None


def is_langsmith(v: object) -> bool:
    if isinstance(obj(v).get("run_type"), str):
        return True
    items = _items(v) or []
    return bool(items) and isinstance(obj(items[0]).get("run_type"), str)


def _collect(doc: object) -> list[Json]:
    out: list[Json] = []

    def visit(r: Json, parent: str | None) -> None:
        run = dict(r)
        if parent is not None and run.get("parent_run_id") is None:
            run["parent_run_id"] = parent
        out.append(run)
        for c in arr(r.get("child_runs")):
            visit(obj(c), str_(r.get("id")))

    items = _items(doc)
    for r in items if items is not None else [obj(doc)]:
        visit(obj(r), None)
    return out


def _parent(r: Json) -> str | None:
    p = str_(r.get("parent_run_id"))
    if p:
        return p
    chain = arr(r.get("parent_run_ids"))
    return str_(chain[-1]) if chain else None


def _trace(r: Json) -> str | None:
    t = str_(r.get("trace_id"))
    if t is not None:
        return t
    return str_(r.get("id")) if _parent(r) is None else None


def _detail(d: object, keys: Sequence[str]) -> float | None:
    o = obj(d)
    raw = obj(o.get("raw"))
    for k in keys:
        n = num(o.get(k))
        if n is None:
            n = num(raw.get(k))
        if n is not None:
            return n
    return None


def _model(r: Json) -> tuple[str | None, str | None]:
    extra = obj(r.get("extra"))
    meta = {**obj(extra.get("metadata")), **obj(r.get("metadata"))}
    params = obj(extra.get("invocation_params"))
    for v in (meta.get("ls_model_name"), params.get("model"), params.get("model_name"), r.get("name")):
        s = str_(v)
        if s is not None:
            return s, str_(meta.get("ls_provider"))
    return None, str_(meta.get("ls_provider"))


def _lc_message(v: object) -> tuple[object, str | None] | None:
    o = obj(v)
    kwargs = obj(o.get("kwargs"))
    if "lc" not in o or "content" not in kwargs:
        return None
    return io_value(kwargs["content"]), str_(kwargs.get("tool_call_id"))


def _tool_args(inputs: object) -> object:
    o = obj(inputs)
    return io_value(o["input"]) if list(o) == ["input"] else inputs


def _tool_result(outputs: object) -> tuple[object, str | None]:
    o = obj(outputs)
    v = io_value(o["output"]) if list(o) == ["output"] else outputs
    msg = _lc_message(v)
    return msg if msg is not None else (v, None)


def _span(r: Json) -> SpanRecord | None:
    rid, trace_id = str_(r.get("id")), _trace(r)
    if rid is None or trace_id is None:
        return None
    kind = (str_(r.get("run_type")) or "").lower()
    start = parse_timestamp(r.get("start_time"))
    start = 0 if start is None else start
    end = parse_timestamp(r.get("end_time"))
    name = str_(r.get("name")) or kind
    attributes: Json = {}
    if kind == "llm":
        model, provider = _model(r)
        attributes = model_attributes(
            model=model,
            provider=provider,
            input=num(r.get("prompt_tokens")),
            output=num(r.get("completion_tokens")),
            cache_read=_detail(r.get("prompt_token_details"), ("cache_read",)),
            cache_write=_detail(r.get("prompt_token_details"), ("cache_creation", "cache_write")),
            reasoning=_detail(r.get("completion_token_details"), ("reasoning",)),
            cost_usd=num(r.get("total_cost")),
        )
    elif kind == "tool":
        result, call_id = _tool_result(r.get("outputs"))
        attributes = tool_attributes(name, _tool_args(r.get("inputs")), result, call_id)
    message = str_(r.get("error"))
    failed = bool(message) or (str_(r.get("status")) or "").lower() == "error"
    return SpanRecord(
        span_id=rid,
        trace_id=trace_id,
        parent_id=_parent(r),
        name=name,
        attributes=attributes,
        start_ms=start,
        end_ms=start if end is None else end,
        error=(message or "") if failed else None,
    )


def langsmith_traces(doc: object) -> list[ImportedTrace]:
    """LangSmith runs to imported traces, one per trace id in first-seen order."""
    runs = _collect(doc)
    spans = [s for s in (_span(r) for r in runs) if s is not None]

    def start(r: Json) -> float:
        t = parse_timestamp(r.get("start_time"))
        return 0 if t is None else t

    keyed = [r for r in runs if str_(r.get("id")) is not None and _trace(r) is not None]
    roots: dict[str, TraceRoot] = {}
    for trace_id, r in roots_of(keyed, lambda r: _trace(r) or "", lambda r: _parent(r) is None, start).items():
        end = parse_timestamp(r.get("end_time"))
        roots[trace_id] = TraceRoot(
            input=r.get("inputs"), output=r.get("outputs"), start_ms=start(r), end_ms=start(r) if end is None else end
        )
    return traces_from_spans("langsmith", spans, roots)
