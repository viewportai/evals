"""Capture from OpenTelemetry spans: OTel GenAI semantic conventions, OpenInference, and the AI SDK's legacy ``ai.*``
spans. Structural: no OpenTelemetry package is required to import this module.

.. code-block:: python

    from opentelemetry.sdk.trace import TracerProvider
    from viewportai.evals.otel import span_processor

    provider = TracerProvider()
    provider.add_span_processor(span_processor())

``span_processor()`` emits an event when a span ends, inside the ``trace()`` scope that ended it. ``import_otlp(doc)``
maps an OTLP JSON export (``{"resourceSpans": [...]}``) to trajectories, one per trace id, for
``viewport-evals import``. GenAI conventions are still in Development, so the attribute map is data: pass
``attributes`` to put your own keys first. Same mapping as ts/src/otel.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from viewportai.core import TRAJECTORY_SCHEMA_URL, iso_timestamp, round_ms

from ._capture import Json, arr, emit_captured, obj, parse_args, usage_of

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from viewportai.core import SinkLike

__all__ = [
    "DEFAULT_ATTRIBUTE_MAP",
    "SpanRecord",
    "ViewportSpanProcessor",
    "import_otlp",
    "otlp_spans",
    "span_processor",
    "span_to_event",
    "trajectories_from_spans",
]

DEFAULT_ATTRIBUTE_MAP: Mapping[str, tuple[str, ...]] = {
    "operation": ("gen_ai.operation.name",),
    "model": ("gen_ai.response.model", "gen_ai.request.model", "llm.model_name", "ai.response.model", "ai.model.id"),
    "provider": ("gen_ai.provider.name", "gen_ai.system", "llm.provider", "llm.system", "ai.model.provider"),
    "response_id": ("gen_ai.response.id", "ai.response.id"),
    "finish_reasons": ("gen_ai.response.finish_reasons", "ai.response.finishReason"),
    "input_tokens": (
        "gen_ai.usage.input_tokens",
        "llm.token_count.prompt",
        "ai.usage.inputTokens",
        "ai.usage.promptTokens",
    ),
    "output_tokens": (
        "gen_ai.usage.output_tokens",
        "llm.token_count.completion",
        "ai.usage.outputTokens",
        "ai.usage.completionTokens",
    ),
    "cache_read_tokens": (
        "gen_ai.usage.cache_read.input_tokens",
        "llm.token_count.prompt_details.cache_read",
        "ai.usage.cachedInputTokens",
    ),
    "cache_write_tokens": (
        "gen_ai.usage.cache_write.input_tokens",
        "gen_ai.usage.cache_creation.input_tokens",
        "llm.token_count.prompt_details.cache_write",
    ),
    "reasoning_tokens": ("gen_ai.usage.reasoning.output_tokens", "llm.token_count.completion_details.reasoning"),
    "tool_name": ("gen_ai.tool.name", "tool.name", "ai.toolCall.name"),
    "tool_call_id": ("gen_ai.tool.call.id", "ai.toolCall.id"),
    "tool_args": ("gen_ai.tool.call.arguments", "tool.parameters", "ai.toolCall.args", "input.value"),
    "tool_result": ("gen_ai.tool.call.result", "ai.toolCall.result", "output.value"),
    "agent_name": ("gen_ai.agent.name", "agent.name"),
    "error_type": ("error.type",),
    "cost_usd": ("viewport.usage.cost_usd",),
}
"""Attribute keys tried in order for each field."""

_MODEL_OPS = frozenset({"chat", "text_completion", "generate_content", "responses"})
_AI_SDK_MODEL_SPANS = re.compile(r"^ai\.(generateText|streamText|generateObject|streamObject)\.do(Generate|Stream)$")


@dataclass(frozen=True, slots=True)
class SpanRecord:
    """A span in a shape both the live processor and the OTLP importer produce."""

    span_id: str
    trace_id: str
    name: str
    attributes: Mapping[str, Any] = field(default_factory=dict[str, Any])
    parent_id: str | None = None
    start_ms: float = 0
    """Epoch milliseconds."""
    end_ms: float = 0
    error: str | None = None
    """The status message when the span failed."""


def _merge(over: Mapping[str, Sequence[str]] | None) -> dict[str, tuple[str, ...]]:
    out = dict(DEFAULT_ATTRIBUTE_MAP)
    for k, v in (over or {}).items():
        out[k] = (*v, *out.get(k, ()))
    return out


def _first(attrs: Mapping[str, Any], keys: Sequence[str]) -> Any:
    for k in keys:
        if attrs.get(k) is not None:
            return attrs[k]
    return None


def _str(v: object) -> str | None:
    return None if v is None else str(v)


def _kind(s: SpanRecord, m: Mapping[str, Sequence[str]]) -> str | None:
    op = _first(s.attributes, m["operation"])
    if isinstance(op, str):
        if op in _MODEL_OPS:
            return "model_call"
        if op == "execute_tool":
            return "tool_call"
        if op in ("invoke_agent", "create_agent"):
            return "agent"
    oi = s.attributes.get("openinference.span.kind")
    kinds = {"LLM": "model_call", "TOOL": "tool_call", "AGENT": "agent"}
    if oi in kinds:
        return kinds[oi]
    if _AI_SDK_MODEL_SPANS.match(s.name):
        return "model_call"
    return "tool_call" if s.name == "ai.toolCall" else None


def span_to_event(s: SpanRecord, attributes: Mapping[str, Sequence[str]] | None = None) -> Json | None:
    """The event for one span, or None when the span is not a GenAI operation. ``parent_id`` is left to the caller."""
    m = _merge(attributes)
    kind = _kind(s, m)
    if kind is None:
        return None
    a = s.attributes
    error = {"type": _str(_first(a, m["error_type"])) or "Error", "message": s.error} if s.error is not None else None
    base: Json = {
        "id": s.span_id,
        "started_at": iso_timestamp(s.start_ms),
        "latency_ms": max(0, round_ms(s.end_ms - s.start_ms)),
    }
    if kind == "model_call":
        reasons: Any = _first(a, m["finish_reasons"])
        many = isinstance(reasons, (list, tuple))
        listed: list[Any] = list(reasons) if many else []  # pyright: ignore[reportUnknownArgumentType]
        finish: object = (listed[0] if listed else None) if many else reasons
        e: Json = {
            "type": "model_call",
            **base,
            "model": _str(_first(a, m["model"])) or "unknown",
            "provider": _str(_first(a, m["provider"])),
            "response_id": _str(_first(a, m["response_id"])),
            "finish_reason": _str(finish),
            "usage": usage_of(
                input=_first(a, m["input_tokens"]),
                output=_first(a, m["output_tokens"]),
                cache_read=_first(a, m["cache_read_tokens"]),
                cache_write=_first(a, m["cache_write_tokens"]),
                reasoning=_first(a, m["reasoning_tokens"]),
                cost_usd=_first(a, m["cost_usd"]),
            ),
            "error": error,
        }
    elif kind == "tool_call":
        e = {
            "type": "tool_call",
            **base,
            "tool_name": _str(_first(a, m["tool_name"])) or s.name,
            "call_id": _str(_first(a, m["tool_call_id"])),
            "args": parse_args(_first(a, m["tool_args"])),
        }
        if error is not None:
            e["error"] = error
        else:
            e["result"] = parse_args(_first(a, m["tool_result"]))
    else:
        e = {"type": "agent", **base, "name": _str(_first(a, m["agent_name"])) or s.name, "error": error}
    return {k: v for k, v in e.items() if v is not None}


# ---------------------------------------------------------------- live: a SpanProcessor


def _hex(n: int, width: int) -> str:
    return format(n, f"0{width}x")


def _record(span: Any) -> SpanRecord:
    ctx = span.context
    parent = getattr(span, "parent", None)
    status = getattr(span, "status", None)
    code = getattr(getattr(status, "status_code", None), "name", None)
    return SpanRecord(
        span_id=_hex(ctx.span_id, 16),
        trace_id=_hex(ctx.trace_id, 32),
        parent_id=_hex(parent.span_id, 16) if parent is not None else None,
        name=str(span.name),
        attributes=dict(span.attributes or {}),
        start_ms=(span.start_time or 0) / 1e6,
        end_ms=(span.end_time or span.start_time or 0) / 1e6,
        error=str(getattr(status, "description", None) or "") if code == "ERROR" else None,
    )


class ViewportSpanProcessor:
    """An OpenTelemetry ``SpanProcessor`` (structural: add it with ``provider.add_span_processor``) that turns GenAI
    spans into Viewport events as they end. It never exports anything. Events are parented to the nearest enclosing
    agent span."""

    def __init__(self, *, sink: SinkLike | None = None, attributes: Mapping[str, Sequence[str]] | None = None) -> None:
        self.sink = sink
        self.attributes = attributes
        self._map = _merge(attributes)
        self._parents: dict[str, str | None] = {}
        self._agents: set[str] = set()

    def _nearest_agent(self, sid: str | None) -> str | None:
        hops = 0
        while sid is not None and hops < 1000:
            if sid in self._agents:
                return sid
            sid, hops = self._parents.get(sid), hops + 1
        return None

    def on_start(self, span: Any, parent_context: Any = None) -> None:
        rec = _record(span)
        self._parents[rec.span_id] = rec.parent_id
        if _kind(rec, self._map) == "agent":
            self._agents.add(rec.span_id)

    def _on_ending(self, span: Any) -> None:
        return None

    def on_end(self, span: Any) -> None:
        rec = _record(span)
        e = span_to_event(rec, self.attributes)
        if e is not None:
            parent = self._nearest_agent(rec.parent_id)
            emit_captured({**e, **({"parent_id": parent} if parent else {})}, "spans", sink=self.sink)
        self._parents.pop(rec.span_id, None)
        self._agents.discard(rec.span_id)

    def shutdown(self) -> None:
        return None

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


def span_processor(
    *, sink: SinkLike | None = None, attributes: Mapping[str, Sequence[str]] | None = None
) -> ViewportSpanProcessor:
    """A span processor for your tracer provider: ``provider.add_span_processor(span_processor())``."""
    return ViewportSpanProcessor(sink=sink, attributes=attributes)


# ---------------------------------------------------------------- files: OTLP JSON


def _otlp_value(v: object) -> object:
    d = obj(v)
    if "stringValue" in d:
        return d["stringValue"]
    if "intValue" in d:
        return int(d["intValue"])
    if "doubleValue" in d:
        return d["doubleValue"]
    if "boolValue" in d:
        return d["boolValue"]
    if "arrayValue" in d:
        return [_otlp_value(x) for x in arr(obj(d["arrayValue"]).get("values"))]
    return None


def _nanos(v: object) -> float:
    try:
        return float(v) / 1e6 if isinstance(v, (str, int, float)) and not isinstance(v, bool) else 0
    except ValueError:
        return 0


def otlp_spans(doc: object) -> list[SpanRecord]:
    """Spans from an OTLP JSON export (``{"resourceSpans": [{"scopeSpans": [{"spans": [...]}]}]}``)."""
    out: list[SpanRecord] = []
    for rs in arr(obj(doc).get("resourceSpans")):
        for ss in arr(obj(rs).get("scopeSpans")):
            for raw in arr(obj(ss).get("spans")):
                span = obj(raw)
                attrs = {
                    str(obj(kv).get("key")): _otlp_value(obj(kv).get("value")) for kv in arr(span.get("attributes"))
                }
                status = obj(span.get("status"))
                failed = status.get("code") in (2, "STATUS_CODE_ERROR")
                out.append(
                    SpanRecord(
                        span_id=str(span.get("spanId") or ""),
                        trace_id=str(span.get("traceId") or ""),
                        parent_id=str(span["parentSpanId"]) if span.get("parentSpanId") else None,
                        name=str(span.get("name") or ""),
                        attributes=attrs,
                        start_ms=_nanos(span.get("startTimeUnixNano")),
                        end_ms=_nanos(span.get("endTimeUnixNano")),
                        error=str(status.get("message") or "") if failed else None,
                    )
                )
    return out


def trajectories_from_spans(
    spans: Sequence[SpanRecord], *, attributes: Mapping[str, Sequence[str]] | None = None
) -> list[tuple[str, dict[str, Any]]]:
    """Spans to ``(trace id, trajectory)`` pairs, one per trace id (first-seen order), events in completion order
    (stable for ties), each parented to its nearest ancestor span that is also an event. Shared by the OTLP importer
    and the Langfuse, LangSmith and Braintrust importers, which map their records to spans first."""
    by_id = {s.span_id: s for s in spans}
    by_trace: dict[str, list[tuple[SpanRecord, Json]]] = {}
    for s in spans:
        e = span_to_event(s, attributes)
        if e is not None:
            by_trace.setdefault(s.trace_id, []).append((s, e))
    out: list[tuple[str, dict[str, Any]]] = []
    for trace_id, items in by_trace.items():
        emitted = {s.span_id for s, _ in items}
        events: list[Json] = []
        for s, e in sorted(items, key=lambda x: x[0].end_ms):
            parent, hops = s.parent_id, 0
            while parent is not None and parent not in emitted and hops < 1000:
                p = by_id.get(parent)
                parent, hops = (p.parent_id if p else None), hops + 1
            events.append({**e, "parent_id": parent} if parent else e)
        start = min(s.start_ms for s, _ in items)
        end = max(s.end_ms for s, _ in items)
        out.append(
            (
                trace_id,
                {
                    "$schema": TRAJECTORY_SCHEMA_URL,
                    "started_at": iso_timestamp(start),
                    "latency_ms": math.floor(end - start + 0.5),
                    "events": events,
                },
            )
        )
    return out


def import_otlp(doc: object, *, attributes: Mapping[str, Sequence[str]] | None = None) -> list[dict[str, Any]]:
    """OTLP JSON GenAI spans to trajectories, one per trace id (first-seen order), events in completion order, each
    parented to its nearest ancestor span that is also an event."""
    return [t for _, t in trajectories_from_spans(otlp_spans(doc), attributes=attributes)]
