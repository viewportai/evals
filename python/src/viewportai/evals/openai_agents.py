"""Capture for the OpenAI Agents SDK (``openai-agents``).

Installed automatically by ``trace()``: a ``TracingProcessor`` added with ``add_trace_processor``, which keeps your
own exporters. Span mapping:

================  ==================================================================================
span              event
================  ==================================================================================
``agent``         ``agent`` (name), parent of everything the agent did
``response``      ``model_call`` with ``response_id``, model and usage from the Responses API response
``generation``    ``model_call`` with model and usage (Chat Completions models, fakes)
``function``      ``tool_call`` (args from the JSON input, result or the span's error)
``handoff``       ``handoff`` (from_agent, to_agent)
``guardrail``     ``guardrail`` (name, triggered)
================  ==================================================================================

Function spans carry no tool call id; it is recovered from the preceding Responses API span when the run records
sensitive data (the default), and is absent otherwise. With ``OPENAI_AGENTS_DISABLE_TRACING`` set nothing is
captured, and a run that asserts on the trajectory reports ``evals.nothing_captured``. For tests,
``script(...).openai_agents()`` is a ``Model`` that plays the script.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import datetime
from typing import Any

from agents import add_trace_processor
from agents.items import ModelResponse
from agents.models.interface import Model
from agents.testing import assistant_message, function_call
from agents.tracing import Span, Trace, TracingProcessor, generation_span
from agents.usage import Usage
from openai.types.responses import Response, ResponseCompletedEvent, ResponseUsage
from openai.types.responses.response_usage import InputTokensDetails, OutputTokensDetails
from viewportai.core import SinkLike

from ._capture import Json, arr, emit_captured, model_call_event, obj, parse_args, usage_of
from ._instrument import capturing
from .openai import responses_usage
from .testing import ResolvedTurn, Script

__all__ = ["ScriptedAgentsModel", "ViewportProcessor", "auto_instrument"]


def _latency(span: Span[Any]) -> float | None:
    if not span.started_at or not span.ended_at:
        return None
    try:
        a, b = datetime.fromisoformat(span.started_at), datetime.fromisoformat(span.ended_at)
    except ValueError:
        return None
    return round((b - a).total_seconds() * 1000, 3)


def _dump(v: object) -> Json:
    dump = getattr(v, "model_dump", None)
    return obj(dump()) if callable(dump) else obj(v)


class ViewportProcessor(TracingProcessor):
    """A TracingProcessor that turns Agents SDK spans into Viewport events. Usually installed for you."""

    def __init__(self, *, sink: SinkLike | None = None) -> None:
        self.sink = sink
        self._parents: dict[str, str | None] = {}
        self._agents: set[str] = set()
        self._requested: list[tuple[str, str, str]] = []

    def _call_id(self, name: str, args: object) -> str | None:
        for i, (n, a, cid) in enumerate(self._requested):
            if n == name and a == args:
                del self._requested[i]
                return cid
        return None

    def _ancestor(self, parent: str | None) -> str | None:
        hops = 0
        while parent is not None and hops < 1000:
            if parent in self._agents:
                return f"oai_{parent}"
            parent, hops = self._parents.get(parent), hops + 1
        return None

    def _event(self, span: Span[Any]) -> Json | None:  # noqa: PLR0911 - one mapping per span type
        d = span.span_data
        kind = getattr(d, "type", None)
        base: Json = {
            "id": f"oai_{span.span_id}",
            "parent_id": self._ancestor(span.parent_id),
            "started_at": span.started_at,
            "latency_ms": _latency(span),
        }
        base = {k: v for k, v in base.items() if v is not None}
        err = span.error
        error = (
            {"type": "ToolError", "message": str(obj(err.get("data")).get("error") or err.get("message"))}
            if err
            else None
        )
        if kind == "agent":
            return {**base, "type": "agent", "name": str(d.name), **({"error": error} if error else {})}
        if kind == "response":
            r = _dump(getattr(d, "response", None))
            for o in arr(r.get("output")):
                item = obj(o)
                if item.get("type") == "function_call" and isinstance(item.get("call_id"), str):
                    self._requested.append((str(item.get("name")), str(item.get("arguments")), item["call_id"]))
            e = model_call_event(
                model=str(r.get("model") or "unknown"),
                provider="openai",
                response_id=r.get("id") if isinstance(r.get("id"), str) else None,
                usage=responses_usage(r.get("usage")),
                error=RuntimeError(err.get("message")) if err else None,
            )
            return {**e, **base}
        if kind == "generation":
            u = obj(getattr(d, "usage", None))
            details = obj(u.get("details"))
            usage = usage_of(
                input=u.get("input_tokens"),
                output=u.get("output_tokens"),
                cache_read=details.get("cached_tokens", obj(details.get("input_tokens_details")).get("cached_tokens")),
            )
            return {
                **model_call_event(model=str(getattr(d, "model", None) or "unknown"), provider="openai", usage=usage),
                **base,
            }
        if kind == "function":
            name = str(d.name)
            tc: Json = {"type": "tool_call", "tool_name": name, "args": parse_args(d.input)}
            cid = self._call_id(name, d.input)
            if cid is not None:
                tc["call_id"] = cid
            if error is not None:
                tc["error"] = error
            else:
                tc["result"] = parse_args(d.output)
            return {**tc, **base}
        if kind == "handoff":
            h: Json = {
                "type": "handoff",
                "from_agent": getattr(d, "from_agent", None),
                "to_agent": getattr(d, "to_agent", None),
            }
            return {**base, **{k: v for k, v in h.items() if v is not None}}
        if kind == "guardrail":
            return {
                **base,
                "type": "guardrail",
                "name": getattr(d, "name", None),
                "triggered": getattr(d, "triggered", False) is True,
            }
        return None

    def on_trace_start(self, trace: Trace) -> None:
        return None

    def on_trace_end(self, trace: Trace) -> None:
        return None

    def on_span_start(self, span: Span[Any]) -> None:
        self._parents[span.span_id] = span.parent_id
        if getattr(span.span_data, "type", None) == "agent":
            self._agents.add(span.span_id)

    def on_span_end(self, span: Span[Any]) -> None:
        e = self._event(span)
        self._parents.pop(span.span_id, None)
        if e is not None and (self.sink is not None or capturing("openai_agents")):
            emit_captured(e, "framework", sink=self.sink)
        if getattr(span.span_data, "type", None) == "agent":
            self._agents.discard(span.span_id)

    def shutdown(self) -> None:
        return None

    def force_flush(self) -> None:
        return None


_installed = False


def auto_instrument() -> None:
    """Add the processor to the SDK's trace provider, next to your own processors. Idempotent."""
    global _installed  # noqa: PLW0603 - one processor per process
    if _installed:
        return
    add_trace_processor(ViewportProcessor())
    _installed = True


# ---------------------------------------------------------------- scripted model for tests


class ScriptedAgentsModel(Model):
    """An Agents SDK ``Model`` that plays a ``Script`` (Responses API output items, usage per spec)."""

    def __init__(self, script: Script) -> None:
        self.script = script

    def _turn(self, input: Any, tools: list[Any]) -> ResolvedTurn:
        from .testing import ScriptRequest  # noqa: PLC0415

        messages = [input] if isinstance(input, str) else arr(input)
        names = [str(getattr(t, "name", "")) for t in tools]
        return self.script.next(ScriptRequest(messages=messages, tools=names, model=self.script.model, raw=input))

    @staticmethod
    def _output(t: ResolvedTurn) -> list[Any]:
        out: list[Any] = [assistant_message(t.text, item_id=f"msg_{t.response_id}")] if t.text else []
        out += [function_call(c.name, c.raw if c.raw is not None else c.args, call_id=c.id) for c in t.calls]
        return out

    @staticmethod
    def _usage(t: ResolvedTurn) -> Usage:
        return Usage(
            requests=1,
            input_tokens=t.usage["input_tokens"],
            output_tokens=t.usage["output_tokens"],
            total_tokens=t.usage["input_tokens"] + t.usage["output_tokens"],
            input_tokens_details=InputTokensDetails(
                cached_tokens=t.usage.get("cache_read_tokens", 0),
                cache_write_tokens=t.usage.get("cache_write_tokens", 0),
            ),
            output_tokens_details=OutputTokensDetails(reasoning_tokens=0),
        )

    async def get_response(
        self,
        system_instructions: Any,
        input: Any,
        model_settings: Any,
        tools: Any,
        output_schema: Any,
        handoffs: Any,
        tracing: Any,
        **kwargs: Any,
    ) -> ModelResponse:
        with generation_span(model=self.script.model) as span:
            t = self._turn(input, [*tools, *handoffs])
            span.span_data.usage = {"input_tokens": t.usage["input_tokens"], "output_tokens": t.usage["output_tokens"]}
            return ModelResponse(output=self._output(t), usage=self._usage(t), response_id=t.response_id)

    async def stream_response(
        self,
        system_instructions: Any,
        input: Any,
        model_settings: Any,
        tools: Any,
        output_schema: Any,
        handoffs: Any,
        tracing: Any,
        **kwargs: Any,
    ) -> AsyncIterator[Any]:
        with generation_span(model=self.script.model) as span:
            t = self._turn(input, [*tools, *handoffs])
            span.span_data.usage = {"input_tokens": t.usage["input_tokens"], "output_tokens": t.usage["output_tokens"]}
            u = self._usage(t)
            response = Response(
                id=t.response_id,
                created_at=0,
                model=t.model,
                object="response",
                output=self._output(t),
                parallel_tool_calls=True,
                tool_choice="auto",
                tools=[],
                status="completed",
                usage=ResponseUsage(
                    input_tokens=u.input_tokens,
                    output_tokens=u.output_tokens,
                    total_tokens=u.total_tokens,
                    input_tokens_details=InputTokensDetails(
                        cached_tokens=t.usage.get("cache_read_tokens", 0),
                        cache_write_tokens=t.usage.get("cache_write_tokens", 0),
                    ),
                    output_tokens_details=OutputTokensDetails(reasoning_tokens=0),
                ),
            )
        yield ResponseCompletedEvent(type="response.completed", response=response, sequence_number=0)
