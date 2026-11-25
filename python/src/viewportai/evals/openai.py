"""Capture for the OpenAI Python SDK (``openai``).

.. code-block:: python

    from openai import OpenAI
    from viewportai.evals.openai import wrap

    client = wrap(OpenAI())

``wrap`` observes the client's HTTP traffic, so Chat Completions and the Responses API are recorded whatever helper
made the call (``create``, ``parse``, ``stream()``, streaming or not). One ``model_call`` per round trip; tool calls
are recorded when their output comes back (``role: "tool"`` messages or ``function_call_output`` items).
Streaming Chat Completions report usage only with ``stream_options={"include_usage": True}``; the wrapper never
changes your request, so without it the call is recorded without usage and a one-time warning says so.
"""

from __future__ import annotations

import warnings
from typing import TYPE_CHECKING, TypeVar

from ._capture import (
    Exchange,
    Json,
    Timer,
    ToolCallPairing,
    arr,
    emit_captured,
    model_call_event,
    obj,
    observe_client,
    parse_args,
    text_of,
    usage_of,
)

if TYPE_CHECKING:
    from viewportai.core import SinkLike

C = TypeVar("C")

__all__ = ["chat_usage", "completion_from_chunks", "responses_usage", "wrap"]


def chat_usage(u: object) -> Json | None:
    """Chat Completions usage (``prompt_tokens`` already includes cached tokens)."""
    d = obj(u)
    if not d:
        return None
    return usage_of(
        input=d.get("prompt_tokens"),
        output=d.get("completion_tokens"),
        cache_read=obj(d.get("prompt_tokens_details")).get("cached_tokens"),
        reasoning=obj(d.get("completion_tokens_details")).get("reasoning_tokens"),
    )


def responses_usage(u: object) -> Json | None:
    d = obj(u)
    if not d:
        return None
    return usage_of(
        input=d.get("input_tokens"),
        output=d.get("output_tokens"),
        cache_read=obj(d.get("input_tokens_details")).get("cached_tokens"),
        reasoning=obj(d.get("output_tokens_details")).get("reasoning_tokens"),
    )


def completion_from_chunks(chunks: list[object]) -> Json:
    """Rebuild a chat completion from ``chat.completion.chunk`` events."""
    c: Json = {}
    calls: dict[int, Json] = {}
    text = ""
    finish: str | None = None
    for raw in chunks:
        chunk = obj(raw)
        for k in ("id", "model"):
            if isinstance(chunk.get(k), str):
                c[k] = chunk[k]
        if isinstance(chunk.get("usage"), dict):
            c["usage"] = chunk["usage"]
        choices = arr(chunk.get("choices"))
        choice = obj(choices[0]) if choices else {}
        delta = obj(choice.get("delta"))
        if isinstance(delta.get("content"), str):
            text += delta["content"]
        for t in arr(delta.get("tool_calls")):
            tc = obj(t)
            slot = calls.setdefault(int(tc.get("index", 0)), {"arguments": ""})
            fn = obj(tc.get("function"))
            if isinstance(tc.get("id"), str):
                slot["id"] = tc["id"]
            if isinstance(fn.get("name"), str):
                slot["name"] = fn["name"]
            if isinstance(fn.get("arguments"), str):
                slot["arguments"] += fn["arguments"]
        if isinstance(choice.get("finish_reason"), str):
            finish = choice["finish_reason"]
    tool_calls = [
        {"id": s.get("id"), "type": "function", "function": {"name": s.get("name"), "arguments": s["arguments"]}}
        for _, s in sorted(calls.items())
    ]
    message = {"role": "assistant", "content": text, "tool_calls": tool_calls}
    return {**c, "choices": [{"index": 0, "finish_reason": finish, "message": message}]}


_warned = False


def _warn_stream_usage() -> None:
    global _warned  # noqa: PLW0603 - warn once per process
    if not _warned:
        _warned = True
        warnings.warn(
            "viewport-evals: a streaming chat completion without stream_options.include_usage was recorded without "
            "token usage; budgets on it will fail",
            stacklevel=2,
        )


class _Recorder:
    def __init__(self, sink: SinkLike | None) -> None:
        self.sink = sink
        self.pairing = ToolCallPairing()

    def _close(self, call_id: object, result: object) -> None:
        if isinstance(call_id, str):
            e = self.pairing.resolved(call_id, result=result)
            if e is not None:
                emit_captured(e, "client", sink=self.sink)

    def request(self, path: str, body: Json) -> None:
        if path.endswith("/chat/completions"):
            for m in arr(body.get("messages")):
                msg = obj(m)
                if msg.get("role") == "tool":
                    self._close(msg.get("tool_call_id"), text_of(msg.get("content")))
        elif isinstance(body.get("input"), list):
            for item in body["input"]:
                i = obj(item)
                if i.get("type") == "function_call_output":
                    self._close(i.get("call_id"), text_of(i.get("output")))

    def response(self, exchange: Exchange, timer: Timer) -> None:
        body: object = exchange.body
        calls: list[tuple[str, str, object]] = []
        if exchange.path.endswith("/chat/completions"):
            if exchange.streamed:
                chunks: list[object] = body  # type: ignore[assignment]
                c = completion_from_chunks(chunks)
                if "usage" not in c:
                    _warn_stream_usage()
            else:
                c = obj(body)
            choices = arr(c.get("choices"))
            choice = obj(choices[0]) if choices else {}
            for t in arr(obj(choice.get("message")).get("tool_calls")):
                fn = obj(obj(t).get("function"))
                calls.append((str(obj(t).get("id")), str(fn.get("name")), parse_args(fn.get("arguments"))))
            model, rid, finish, usage = (
                c.get("model"),
                c.get("id"),
                choice.get("finish_reason"),
                chat_usage(c.get("usage")),
            )
        else:
            if exchange.streamed:
                events: list[object] = body  # type: ignore[assignment]
                finals = [
                    obj(obj(e).get("response"))
                    for e in events
                    if obj(e).get("type") in ("response.completed", "response.incomplete", "response.failed")
                ]
                r = finals[-1] if finals else {}
            else:
                r = obj(body)
            for o in arr(r.get("output")):
                item = obj(o)
                if item.get("type") == "function_call":
                    calls.append((str(item.get("call_id")), str(item.get("name")), parse_args(item.get("arguments"))))
            incomplete = obj(r.get("incomplete_details")).get("reason")
            finish = (
                incomplete
                if isinstance(incomplete, str)
                else "tool_calls"
                if calls
                else str(r.get("status") or "completed")
            )
            model, rid, usage = r.get("model"), r.get("id"), responses_usage(r.get("usage"))
        emit_captured(
            model_call_event(
                model=str(model or exchange.request.get("model") or "unknown"),
                provider="openai",
                response_id=rid if isinstance(rid, str) else None,
                finish_reason=finish if isinstance(finish, str) else None,
                usage=usage,
                timer=timer,
            ),
            "client",
            sink=self.sink,
        )
        for call_id, name, args in calls:
            self.pairing.issued(call_id, name, args)

    def failure(self, path: str, body: Json, status: int, error: Exception, timer: Timer) -> None:
        model = str(body.get("model") or "unknown")
        emit_captured(
            model_call_event(model=model, provider="openai", timer=timer, error=error), "client", sink=self.sink
        )


def wrap(client: C, *, sink: SinkLike | None = None) -> C:
    """Record every model call made through this OpenAI client (sync or async). Returns the same client."""
    observe_client(client, _Recorder(sink), ("/chat/completions", "/responses"))
    return client
