"""Claude Agent SDK capture against the real Claude Code child process (bundled with the SDK), served by a scripted
fake Anthropic API on 127.0.0.1. No keys."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Any

from claude_agent_sdk import ClaudeAgentOptions, HookMatcher

from viewportai.evals import MemoryFixtureStore, trace, trace_fixture
from viewportai.evals._replay import transport
from viewportai.evals.claude_agent_sdk import capture, query
from viewportai.evals.testing import reply, script, tool_call

CWD = tempfile.mkdtemp(prefix="viewport-cas-")


def options(env: dict[str, str], **kw: Any) -> ClaudeAgentOptions:
    return ClaudeAgentOptions(
        cwd=CWD,
        permission_mode="bypassPermissions",
        setting_sources=[],
        env={**os.environ, **env},
        **kw,
    )


def bash_then_reply() -> Any:
    return script(tool_call("Bash", command="echo hi", description="say hi"), reply("Said hi."))


async def run(opts: ClaudeAgentOptions) -> str | None:
    out: str | None = None
    async for m in query(prompt="say hi", options=opts):
        if type(m).__name__ == "ResultMessage" and getattr(m, "subtype", None) == "success":
            out = m.result
    return out


async def test_tool_calls_from_hooks_and_model_calls_from_messages() -> None:
    model = bash_then_reply()
    mine = 0

    async def my_hook(_i: Any, _id: str | None, _c: Any) -> Any:
        nonlocal mine
        mine += 1
        return {}

    with model.claude_agent_sdk() as server:
        opts = options(server.env, hooks={"PostToolUse": [HookMatcher(hooks=[my_hook])]})
        async with trace(fixture=False, instrument=False) as t:
            t.output = await run(opts)
    assert t.output == "Said hi."
    assert mine == 1  # the user's own hook still runs
    assert t.tool_names == ["Bash"]
    assert t.tool_calls[0].call_id == "call_1_1"
    assert t.tool_calls[0].args == {"command": "echo hi", "description": "say hi"}
    assert [(m.response_id, m.provider, m.finish_reason) for m in t.model_calls] == [
        ("fake_1", "anthropic", "tool_use"),
        ("fake_2", "anthropic", "end_turn"),
    ]
    assert t.model_calls[0].usage is not None and t.model_calls[0].usage.input_tokens == 100
    model.assert_consumed()


async def test_record_through_the_proxy_then_replay(tmp_path: Path) -> None:
    store = MemoryFixtureStore()
    path = str(tmp_path / "cas.fixture.json")
    server = bash_then_reply().claude_agent_sdk()
    try:
        with trace_fixture(path, "cas"):
            async with trace(mode="record", store=store, instrument=False) as rec:
                rec.output = await run(options(server.env))
    finally:
        server.close()
    with trace_fixture(path, "cas"):
        async with trace(mode="replay", store=store, instrument=False) as rep:
            rep.output = await run(options(server.env))
    transport.uninstall()
    assert rep.output == rec.output == "Said hi."
    assert rep.tool_names == ["Bash"]
    assert len(store.files[path]["runs"][0]["exchanges"]) >= 2


async def test_capture_merges_hooks_and_maps_inputs() -> None:
    events: list[dict[str, Any]] = []

    async def mine(_i: Any, _id: str | None, _c: Any) -> Any:
        return {}

    opts = capture(
        ClaudeAgentOptions(model="claude-x", hooks={"PreToolUse": [HookMatcher(hooks=[mine])]}),
        sink=lambda e: events.append(e.model_dump(exclude_none=True)),
    )
    assert opts.model == "claude-x"
    assert opts.hooks is not None
    assert opts.hooks["PreToolUse"][0].hooks == [mine]
    assert sorted(opts.hooks) == ["PostToolUse", "PostToolUseFailure", "PreToolUse", "SubagentStart", "SubagentStop"]
    hook: Any = opts.hooks["SubagentStart"][0].hooks[0]
    await hook({"hook_event_name": "SubagentStart", "agent_id": "s1", "agent_type": "researcher"}, None, None)
    await hook(
        {
            "hook_event_name": "PreToolUse",
            "tool_use_id": "u1",
            "tool_name": "Read",
            "tool_input": {"p": 1},
            "agent_id": "s1",
        },
        "u1",
        None,
    )
    await hook(
        {
            "hook_event_name": "PostToolUseFailure",
            "tool_use_id": "u1",
            "tool_name": "Read",
            "tool_input": {"p": 1},
            "error": "nope",
        },
        "u1",
        None,
    )
    await hook({"hook_event_name": "SubagentStop", "agent_id": "s1", "last_assistant_message": "done"}, None, None)
    assert [e["type"] for e in events] == ["tool_call", "agent"]
    assert events[0]["parent_id"] == "cas_s1" and events[0]["error"]["message"] == "nope"
    assert events[1]["name"] == "researcher" and events[1]["output"] == "done"


async def test_returning_on_the_result_closes_the_child_before_the_loop_ends(monkeypatch: Any) -> None:
    import viewportai.evals.claude_agent_sdk as cas

    class ResultMessage:
        subtype = "success"
        result = "done"
        usage = None
        total_cost_usd = None

    closed: list[str] = []

    async def fake_sdk_query(**_kw: Any) -> Any:
        try:
            yield ResultMessage()
            yield ResultMessage()  # never reached
        finally:
            closed.append("child")

    monkeypatch.setattr(cas, "sdk_query", fake_sdk_query)

    async def first_result() -> Any:
        async for m in query(prompt="hi"):
            return m  # an early return: nothing closes the generator until the loop shuts down
        return None

    m = await first_result()
    assert m.result == "done"
    assert closed == ["child"]  # closed already, inside the running loop
