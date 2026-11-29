"""Streamed secrets are masked across deltas, and the merged stream still replays through the real SDK clients."""

from __future__ import annotations

import contextlib
import json
from typing import TYPE_CHECKING, Any

import httpx
import pytest

from viewportai.evals._replay import ReplaySession, WireRequest, WireResponse

if TYPE_CHECKING:
    from collections.abc import Callable

    from viewportai.evals._replay import Exchange

anthropic = pytest.importorskip("anthropic")
openai = pytest.importorskip("openai")

# A key the model streams back in 4-character pieces, as a prompt injection could make it do.
PIECES = ["sk-p", "roj-", "abcd", "efgh", "ijkl", "mnop", "qrst", "uv"]
SECRET = "".join(PIECES)


def _sse(events: list[tuple[str | None, Any]]) -> str:
    out = ""
    for name, data in events:
        head = f"event: {name}\n" if name else ""
        out += f"{head}data: {data if isinstance(data, str) else json.dumps(data)}\n\n"
    return out


def _anthropic_stream() -> str:
    message: dict[str, Any] = {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-4-6",
        "content": [],
        "stop_reason": None,
        "stop_sequence": None,
        "usage": {"input_tokens": 5, "output_tokens": 1},
    }
    events: list[tuple[str | None, Any]] = [
        ("message_start", {"type": "message_start", "message": message}),
        (
            "content_block_start",
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        ),
    ]
    for text in ["key: ", *PIECES]:
        delta = {"type": "text_delta", "text": text}
        events.append(("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": delta}))
    events.append(("content_block_stop", {"type": "content_block_stop", "index": 0}))
    block: dict[str, Any] = {"type": "tool_use", "id": "toolu_1", "name": "save", "input": {}}
    events.append(("content_block_start", {"type": "content_block_start", "index": 1, "content_block": block}))
    for partial in ['{"note":"', *PIECES, '"}']:
        delta = {"type": "input_json_delta", "partial_json": partial}
        events.append(("content_block_delta", {"type": "content_block_delta", "index": 1, "delta": delta}))
    events.append(("content_block_stop", {"type": "content_block_stop", "index": 1}))
    end = {"stop_reason": "tool_use", "stop_sequence": None}
    events.append(("message_delta", {"type": "message_delta", "delta": end, "usage": {"output_tokens": 20}}))
    events.append(("message_stop", {"type": "message_stop"}))
    return _sse(events)


def _chat_stream() -> str:
    def chunk(delta: dict[str, Any], **extra: Any) -> tuple[str | None, Any]:
        choice = {"index": 0, "delta": delta, "finish_reason": None, **extra}
        body = {
            "id": "chatcmpl_1",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "gpt-x",
            "choices": [choice],
        }
        return (None, body)

    events = [chunk({"role": "assistant", "content": ""})]
    for content in ["key: ", *PIECES]:
        logprobs: dict[str, Any] = {"content": [{"token": content, "logprob": -0.1, "top_logprobs": []}]}
        events.append(chunk({"content": content}, logprobs=logprobs))
    call = {"index": 0, "id": "call_1", "type": "function", "function": {"name": "save", "arguments": ""}}
    events.append(chunk({"tool_calls": [call]}))
    for args in ['{"note":"', *PIECES, '"}']:
        events.append(chunk({"tool_calls": [{"index": 0, "function": {"arguments": args}}]}))
    events.append(chunk({}, finish_reason="tool_calls"))
    events.append((None, "[DONE]"))
    return _sse(events)


def _responses_stream() -> str:
    events: list[tuple[str | None, Any]] = []
    for delta in ["key: ", *PIECES]:
        event: dict[str, Any] = {
            "type": "response.output_text.delta",
            "sequence_number": len(events),
            "item_id": "msg_1",
            "output_index": 0,
            "content_index": 0,
            "delta": delta,
            "logprobs": [{"token": delta, "logprob": -0.1, "top_logprobs": []}],
        }
        events.append(("response.output_text.delta", event))
    for delta in ['{"note":"', *PIECES, '"}']:
        event: dict[str, Any] = {
            "type": "response.function_call_arguments.delta",
            "sequence_number": len(events),
            "item_id": "fc_1",
            "output_index": 1,
            "delta": delta,
        }
        events.append(("response.function_call_arguments.delta", event))
    return _sse(events)


def _client_through(sdk: Any, session: ReplaySession, body: str) -> Any:
    """A client for ``sdk``'s httpx flavor whose every request goes through ``session``, answered with ``body``."""
    lib = getattr(sdk._base_client, "httpx2", httpx)

    def upstream(_request: WireRequest) -> WireResponse:
        return WireResponse(status=200, headers={"content-type": "text/event-stream"}, body=body.encode())

    def handler(request: Any) -> Any:
        wire = WireRequest(method=request.method, url=httpx.URL(str(request.url)), body=request.read())
        served = session.handle(wire, upstream)
        return lib.Response(served.status, headers=served.headers, content=b"".join(served.chunks))

    return lib.Client(transport=lib.MockTransport(handler))


def _joined_strings(exchanges: list[Exchange]) -> str:
    out: list[str] = []

    def walk(v: object) -> None:
        if isinstance(v, str):
            out.append(v)
        elif isinstance(v, list):
            for x in v:  # pyright: ignore[reportUnknownVariableType]
                walk(x)  # pyright: ignore[reportUnknownArgumentType]
        elif isinstance(v, dict):
            for x in v.values():  # pyright: ignore[reportUnknownVariableType]
                walk(x)  # pyright: ignore[reportUnknownArgumentType]

    for e in exchanges:
        for event in e["response"].get("events", []):
            with contextlib.suppress(ValueError):
                walk(json.loads(event.get("data", "")))
    return "".join(out)


def _expect_no_secret(exchanges: list[Exchange]) -> None:
    assert len(exchanges) == 1
    text = "".join(e.get("data", "") for e in exchanges[0]["response"].get("events", []))
    assert "[REDACTED]" in text
    assert SECRET not in text
    assert SECRET not in _joined_strings(exchanges)
    for piece in PIECES[1:-1]:
        assert piece not in text


def _record_then_replay(sdk: Any, body: str, run: Callable[[Any], Any]) -> tuple[Any, Any]:
    recorder = ReplaySession(mode="record")
    live = run(_client_through(sdk, recorder, body))
    _expect_no_secret(recorder.exchanges)
    player = ReplaySession(mode="replay", exchanges=recorder.exchanges)
    replayed = run(_client_through(sdk, player, body))
    player.assert_consumed()
    return live, replayed


def test_anthropic_stream_is_stored_merged_and_replays() -> None:
    def run(http: Any) -> Any:
        client = anthropic.Anthropic(api_key="x", base_url="https://api.anthropic.com", http_client=http)
        messages = [{"role": "user", "content": "hi"}]
        with client.messages.stream(model="claude-sonnet-4-6", max_tokens=100, messages=messages) as stream:
            return stream.get_final_message()

    live, replayed = _record_then_replay(anthropic, _anthropic_stream(), run)
    assert live.content[0].text == f"key: {SECRET}"
    assert replayed.content[0].text == "key: [REDACTED]"
    assert replayed.content[1].name == "save"
    assert replayed.content[1].input == {"note": "[REDACTED]"}


def test_openai_chat_stream_is_stored_merged_and_replays() -> None:
    def run(http: Any) -> Any:
        client = openai.OpenAI(api_key="x", base_url="https://api.openai.com/v1", http_client=http)
        messages = [{"role": "user", "content": "hi"}]
        with client.chat.completions.stream(model="gpt-x", messages=messages) as stream:
            return stream.get_final_completion()

    live, replayed = _record_then_replay(openai, _chat_stream(), run)
    assert live.choices[0].message.content == f"key: {SECRET}"
    message = replayed.choices[0].message
    assert message.content == "key: [REDACTED]"
    assert message.tool_calls[0].function.name == "save"
    assert message.tool_calls[0].function.arguments == '{"note":"[REDACTED]"}'


def test_openai_responses_stream_is_stored_merged_and_replays() -> None:
    def run(http: Any) -> Any:
        client = openai.OpenAI(api_key="x", base_url="https://api.openai.com/v1", http_client=http)
        text = args = ""
        for event in client.responses.create(model="gpt-x", input="hi", stream=True):
            if event.type == "response.output_text.delta":
                text += event.delta
            elif event.type == "response.function_call_arguments.delta":
                args += event.delta
        return text, args

    live, replayed = _record_then_replay(openai, _responses_stream(), run)
    assert live == (f"key: {SECRET}", f'{{"note":"{SECRET}"}}')
    assert replayed == ("key: [REDACTED]", '{"note":"[REDACTED]"}')


def test_a_stream_with_no_secret_is_stored_as_recorded() -> None:
    data = '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}'
    recorder = ReplaySession(mode="record")
    recorder.handle(
        WireRequest(method="POST", url=httpx.URL("https://api.anthropic.com/v1/messages"), body=b"{}"),
        lambda _r: WireResponse(
            status=200,
            headers={"content-type": "text/event-stream"},
            body=f"event: content_block_delta\ndata: {data}\n\n".encode(),
        ),
    )
    assert recorder.exchanges[0]["response"].get("events") == [{"event": "content_block_delta", "data": data}]
