"""anthropic and openai capture against the real SDKs (httpx2 under the hood), with scripted HTTP fakes and a
record -> replay round trip through the replay transport. No keys."""

from __future__ import annotations

import json
from typing import Any

import pytest

from viewportai.evals import trace
from viewportai.evals._replay import ReplaySession, replay_scope
from viewportai.evals.anthropic import anthropic_usage
from viewportai.evals.anthropic import wrap as wrap_anthropic
from viewportai.evals.openai import chat_usage
from viewportai.evals.openai import wrap as wrap_openai
from viewportai.evals.testing import reply, script, tool_call, turn

TOOLS_A: list[dict[str, Any]] = [
    {"name": "lookup_order", "description": "x", "input_schema": {"type": "object", "properties": {}}}
]
TOOLS_O: list[dict[str, Any]] = [
    {"type": "function", "function": {"name": "lookup_order", "parameters": {"type": "object", "properties": {}}}}
]


def client_events(t: Any) -> list[dict[str, Any]]:
    return [e for e in t.to_json()["events"] if e.get("attributes", {}).get("viewport.evals.source") == "client"]


def test_anthropic_create_stream_and_tool_pairing() -> None:
    s = script(tool_call("lookup_order", order_id="A-1"), reply("Refunded."), reply("streamed"))
    client = wrap_anthropic(s.anthropic())
    assert wrap_anthropic(client) is client
    with trace(fixture=False) as t:
        first = client.messages.create(
            model="claude-x", max_tokens=10, messages=[{"role": "user", "content": "hi"}], tools=TOOLS_A
        )
        tool_use = first.content[0]
        client.messages.create(
            model="claude-x",
            max_tokens=10,
            messages=[
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": [tool_use.model_dump()]},
                {
                    "role": "user",
                    "content": [{"type": "tool_result", "tool_use_id": tool_use.id, "content": '{"ok": true}'}],
                },
            ],
        )
        with client.messages.stream(model="claude-x", max_tokens=10, messages=[{"role": "user", "content": "s"}]) as st:
            assert st.get_final_text() == "streamed"
    s.assert_consumed()
    assert t.tool_names == ["lookup_order"]
    assert t.tool_calls[0].args == {"order_id": "A-1"} and t.tool_calls[0].result == {"ok": True}
    assert [m.response_id for m in t.model_calls] == ["fake_1", "fake_2", "fake_3"]
    kinds = [(e["type"], e.get("response_id")) for e in client_events(t)]
    assert kinds == [("model_call", "fake_1"), ("tool_call", None), ("model_call", "fake_2"), ("model_call", "fake_3")]
    assert t.model_calls[0].provider == "anthropic"  # the client event wins over the script's own


async def test_async_anthropic_and_errors() -> None:
    s = script(reply("ok"))
    client = wrap_anthropic(s.async_anthropic())
    with trace(fixture=False) as t:
        await client.messages.create(model="m", max_tokens=5, messages=[{"role": "user", "content": "x"}])
        with pytest.raises(Exception, match="script exhausted"):
            await client.messages.create(model="m", max_tokens=5, messages=[{"role": "user", "content": "y"}])
    errors = [e for e in client_events(t) if e.get("error")]
    assert errors[0]["error"]["type"] == "BadRequestError"


def test_openai_chat_responses_and_streams() -> None:
    s = script(
        tool_call("lookup_order", order_id="A-1"),
        reply("done"),
        turn(reply("streamed")),
        tool_call("lookup_order", id="c9", order_id="B"),
        reply("responses done"),
        reply("rs"),
    )
    client = wrap_openai(s.openai())
    with trace(fixture=False) as t:
        r1 = client.chat.completions.create(model="gpt-x", messages=[{"role": "user", "content": "hi"}], tools=TOOLS_O)
        call = r1.choices[0].message.tool_calls[0]
        client.chat.completions.create(
            model="gpt-x",
            messages=[
                {"role": "user", "content": "hi"},
                r1.choices[0].message.model_dump(exclude_none=True),
                {"role": "tool", "tool_call_id": call.id, "content": "42"},
            ],
        )
        chunks = list(
            client.chat.completions.create(model="gpt-x", messages=[{"role": "user", "content": "s"}], stream=True)
        )
        assert chunks
        resp = client.responses.create(model="gpt-r", input="go")
        client.responses.create(
            model="gpt-r", input=[{"type": "function_call_output", "call_id": resp.output[0].call_id, "output": "7"}]
        )
        with client.responses.stream(model="gpt-r", input="stream") as rs:
            rs.get_final_response()
    s.assert_consumed()
    assert t.tool_names == ["lookup_order", "lookup_order"]
    assert [c.result for c in t.tool_calls] == [42, 7]
    assert len(t.model_calls) == 6
    assert t.model_calls[0].usage is not None and t.model_calls[0].usage.input_tokens == 100


def test_record_then_replay_real_clients(monkeypatch: pytest.MonkeyPatch) -> None:
    """Record through the real SDK's default transport (served by a local fake), then replay offline."""
    import httpx2  # pyright: ignore[reportMissingImports]
    from anthropic import Anthropic

    s = script(reply("recorded answer"))
    handler = s.transport(httpx2).handler
    original = httpx2.HTTPTransport.handle_request

    def upstream(self: Any, request: Any) -> Any:
        request.read()
        return handler(request)

    from viewportai.evals._replay import transport

    transport.uninstall()
    monkeypatch.setattr(httpx2.HTTPTransport, "handle_request", upstream)
    rec = ReplaySession(mode="record")
    client = wrap_anthropic(Anthropic(api_key="sk-test-not-real-0000000000"))
    with replay_scope(rec), trace(fixture=False) as t1:
        client.messages.create(model="claude-x", max_tokens=5, messages=[{"role": "user", "content": "q"}])
    assert rec.recorded_count == 1
    assert "sk-test" not in json.dumps(rec.exchanges)
    transport.uninstall()
    monkeypatch.setattr(httpx2.HTTPTransport, "handle_request", original)

    rep = ReplaySession(mode="replay", exchanges=rec.exchanges)
    with replay_scope(rep), trace(fixture=False) as t2:
        msg = client.messages.create(model="claude-x", max_tokens=5, messages=[{"role": "user", "content": "q"}])
    assert getattr(msg.content[0], "text", None) == "recorded answer"
    assert t2.model_calls[0].response_id == t1.model_calls[0].response_id == "fake_1"
    transport.uninstall()


def test_usage_normalization() -> None:
    assert anthropic_usage({"input_tokens": 10, "output_tokens": 2, "cache_read_input_tokens": 5}) == {
        "input_tokens": 15,
        "output_tokens": 2,
        "cache_read_tokens": 5,
    }
    assert chat_usage({"prompt_tokens": 9, "completion_tokens": 1, "prompt_tokens_details": {"cached_tokens": 4}}) == {
        "input_tokens": 9,
        "output_tokens": 1,
        "cache_read_tokens": 4,
    }
    assert anthropic_usage(None) is None
