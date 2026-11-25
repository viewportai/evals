"""Capture for the Anthropic Python SDK (``anthropic``).

.. code-block:: python

    from anthropic import Anthropic
    from viewportai.evals.anthropic import wrap

    client = wrap(Anthropic())

``wrap`` observes the client's HTTP traffic (it installs a transport on the client's own httpx client), so every
call is recorded whatever helper made it: ``messages.create`` (streaming or not), ``messages.stream()``,
``messages.parse``, ``beta.messages`` and the tool runner. One ``model_call`` per round trip; tool calls are recorded
when their ``tool_result`` comes back in the next request (``is_error`` marks a failure). Works for ``Anthropic``
and ``AsyncAnthropic``; wrapping twice is harmless. Usage follows FOUNDATIONS 2.3 (``input_tokens`` includes cache).
"""

from __future__ import annotations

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

__all__ = ["anthropic_usage", "message_from_events", "wrap"]


def anthropic_usage(u: object) -> Json | None:
    """Anthropic usage (input excludes cache) to core Usage (input includes cache)."""
    d = obj(u)
    if not d:
        return None
    details = obj(d.get("output_tokens_details"))
    return usage_of(
        uncached_input=d.get("input_tokens"),
        output=d.get("output_tokens"),
        cache_read=d.get("cache_read_input_tokens"),
        cache_write=d.get("cache_creation_input_tokens"),
        reasoning=details.get("thinking_tokens", details.get("reasoning_tokens")),
    )


def message_from_events(events: list[object]) -> Json:
    """Rebuild the final message from a streamed ``messages.create`` event list."""
    message: Json = {"content": []}
    content: list[Json] = message["content"]
    partial: dict[int, str] = {}
    for raw in events:
        e = obj(raw)
        t = e.get("type")
        if t == "message_start":
            m = obj(e.get("message"))
            message.update(id=m.get("id"), model=m.get("model"), usage=dict(obj(m.get("usage"))))
        elif t == "content_block_start":
            i = int(e.get("index", len(content)))
            while len(content) <= i:
                content.append({})
            content[i] = dict(obj(e.get("content_block")))
        elif t == "content_block_delta":
            i = int(e.get("index", 0))
            d = obj(e.get("delta"))
            if d.get("type") == "input_json_delta":
                partial[i] = partial.get(i, "") + str(d.get("partial_json") or "")
            elif d.get("type") == "text_delta" and i < len(content):
                content[i]["text"] = str(content[i].get("text", "")) + str(d.get("text") or "")
        elif t == "content_block_stop":
            i = int(e.get("index", 0))
            if i in partial and i < len(content):
                content[i]["input"] = parse_args(partial[i])
        elif t == "message_delta":
            d = obj(e.get("delta"))
            if "stop_reason" in d:
                message["stop_reason"] = d["stop_reason"]
            usage: Json = message.setdefault("usage", {})
            usage.update({k: v for k, v in obj(e.get("usage")).items() if v is not None})
    return message


class _Recorder:
    def __init__(self, sink: SinkLike | None) -> None:
        self.sink = sink
        self.pairing = ToolCallPairing()

    def request(self, path: str, body: Json) -> None:
        for m in arr(body.get("messages")):
            msg = obj(m)
            if msg.get("role") != "user" or not isinstance(msg.get("content"), list):
                continue
            for b in msg["content"]:
                block = obj(b)
                if block.get("type") != "tool_result" or not isinstance(block.get("tool_use_id"), str):
                    continue
                if block.get("is_error") is True:
                    text = text_of(block.get("content"))
                    e = self.pairing.resolved(block["tool_use_id"], error=text if isinstance(text, str) else str(text))
                else:
                    e = self.pairing.resolved(block["tool_use_id"], result=text_of(block.get("content")))
                if e is not None:
                    emit_captured(e, "client", sink=self.sink)

    def response(self, exchange: Exchange, timer: Timer) -> None:
        message = message_from_events(exchange.body) if exchange.streamed else obj(exchange.body)  # type: ignore[arg-type]
        model = str(message.get("model") or exchange.request.get("model") or "unknown")
        emit_captured(
            model_call_event(
                model=model,
                provider="anthropic",
                response_id=message.get("id"),
                finish_reason=message.get("stop_reason"),
                usage=anthropic_usage(message.get("usage")),
                timer=timer,
            ),
            "client",
            sink=self.sink,
        )
        for b in arr(message.get("content")):
            block = obj(b)
            if block.get("type") == "tool_use" and isinstance(block.get("id"), str):
                self.pairing.issued(block["id"], str(block.get("name")), block.get("input") or {})

    def failure(self, path: str, body: Json, status: int, error: Exception, timer: Timer) -> None:
        model = str(body.get("model") or "unknown")
        emit_captured(
            model_call_event(model=model, provider="anthropic", timer=timer, error=error), "client", sink=self.sink
        )


def wrap(client: C, *, sink: SinkLike | None = None) -> C:
    """Record every model call made through this Anthropic client (sync or async). Returns the same client."""
    observe_client(client, _Recorder(sink), ("/v1/messages",))
    return client
