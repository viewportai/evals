# LangGraph's graph builder is only partially typed; this test file is the boundary.
# pyright: reportMissingTypeStubs=false, reportUnknownMemberType=false, reportUnknownVariableType=false
from __future__ import annotations

from typing import Any

import pytest
from langchain_core.tools import tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from viewportai.evals import trace
from viewportai.evals.langgraph import ViewportCallbackHandler, auto_instrument, langchain_usage
from viewportai.evals.testing import reply, script, tool_call, tool_error


@tool
def lookup_order(order_id: str) -> dict[str, str]:
    """Look up an order."""
    return {"order_id": order_id, "status": "damaged"}


@tool
def issue_refund(order_id: str, amount: float) -> str:
    """Refund an order."""
    if amount > 100:
        raise ValueError("over the limit")
    return f"R-{order_id[2:]}"


def agent_for(*steps: object) -> tuple[Any, Any]:
    """A plain LangGraph tool loop: a model node and a ToolNode."""
    s = script(*steps)  # type: ignore[arg-type]
    model = s.langgraph().bind_tools([lookup_order, issue_refund])

    def call_model(state: MessagesState) -> dict[str, Any]:
        return {"messages": [model.invoke(state["messages"])]}

    g = StateGraph(MessagesState)
    g.add_node("model", call_model)
    g.add_node("tools", ToolNode([lookup_order, issue_refund], handle_tool_errors=True))
    g.add_edge(START, "model")
    g.add_conditional_edges("model", tools_condition)
    g.add_edge("tools", "model")
    return s, g.compile(name="support")


def test_react_agent_is_captured_automatically() -> None:
    auto_instrument()
    s, agent = agent_for(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 issued."),
    )
    with trace(fixture=False) as t:
        out = agent.invoke({"messages": [("user", "My order A-1001 arrived damaged.")]})
        t.output = out["messages"][-1].content
    s.assert_consumed()
    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001")
    assert t.tool_calls[0].result == {"order_id": "A-1001", "status": "damaged"}
    assert t.tool_calls[1].result == "R-1001"
    assert t.tool_calls[0].call_id == "call_1_1"
    assert len(t.model_calls) == 3  # framework events win over the script's own (same response ids)
    assert t.model_calls[0].id is not None and t.model_calls[0].id.startswith("lc_")
    assert [a.name for a in t.agents] == ["support"]
    assert t.within("support").tool_names == ["lookup_order", "issue_refund"]
    assert t.meets({"agents": {"within": {"support": {"model_calls": 3}}}})


async def test_async_tool_errors_and_invalid_calls() -> None:
    auto_instrument()
    _, agent = agent_for(
        tool_call("issue_refund", order_id="A-1", amount=500),
        tool_error("lookup_order"),
        reply("Escalated."),
    )
    with trace(fixture=False) as t:
        await agent.ainvoke({"messages": [("user", "refund 500")]})
    failed = [c for c in t.tool_calls if c.error is not None]
    assert failed[0].tool_name == "issue_refund"
    assert "over the limit" in failed[0].error.message  # type: ignore[union-attr]
    assert any(c.error is not None and c.error.type == "invalid_tool_call" for c in t.tool_calls)


def test_explicit_handler_and_usage() -> None:
    s = script(reply("hi", usage={"input_tokens": 50, "output_tokens": 5, "cache_read_tokens": 20}))
    model = s.langgraph()
    events: list[dict[str, object]] = []
    model.invoke(
        "hello",
        config={"callbacks": [ViewportCallbackHandler(sink=lambda e: events.append(e.model_dump(exclude_none=True)))]},
    )
    calls = [e for e in events if e["type"] == "model_call"]
    assert calls[0]["usage"] == {"input_tokens": 50, "output_tokens": 5, "cache_read_tokens": 20}
    assert langchain_usage({"input_tokens": 3, "output_tokens": 1, "input_token_details": {"cache_creation": 2}}) == {
        "input_tokens": 3,
        "output_tokens": 1,
        "cache_write_tokens": 2,
    }
    assert langchain_usage(None) is None
    with pytest.raises(Exception, match="script exhausted"):
        model.invoke("again")


def test_hand_emitted_model_call_span_around_a_framework_call_counts_once() -> None:
    """A common pattern: a core span({"type": "model_call"}) around MODEL.invoke inside a LangGraph run, with the
    LangGraph adapter installed by trace(). The hand-written span is what the user meant; the adapter's copy goes."""
    from viewportai.core import span

    auto_instrument()
    llm = script(tool_call("lookup_order", order_id="A-1"), reply("done")).langgraph()

    def model_step(messages: list[Any]) -> Any:
        with span({"type": "model_call", "model": "detailer", "provider": "scripted"}) as s:
            ai = llm.invoke(messages)
            u = ai.usage_metadata or {}
            s.set(usage={"input_tokens": u.get("input_tokens", 0), "output_tokens": u.get("output_tokens", 0)})
        return ai

    def call_model(state: MessagesState) -> dict[str, Any]:
        return {"messages": [model_step(state["messages"])]}

    g = StateGraph(MessagesState)
    g.add_node("model", call_model)
    g.add_node("tools", ToolNode([lookup_order]))
    g.add_edge(START, "model")
    g.add_conditional_edges("model", tools_condition)
    g.add_edge("tools", "model")
    with trace(fixture=False) as t:
        graph: Any = g.compile(name="support")
        graph.invoke({"messages": [("user", "refund")]})
    assert len(t.model_calls) == 2
    assert {m.provider for m in t.model_calls} == {"scripted"}
    assert t.meets({"model_calls": 2})


def test_instrument_warns_when_the_framework_is_there_but_its_adapter_fails(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import viewportai.evals.langgraph as adapter
    from viewportai.evals._instrument import instrument, reset_instrumentation

    def broken() -> None:
        raise RuntimeError("hook API changed")

    monkeypatch.setattr(adapter, "auto_instrument", broken)
    reset_instrumentation()
    with caplog.at_level("WARNING", logger="viewportai.evals"):
        assert instrument(["langgraph"]) == []
    assert "langchain_core is installed but its capture adapter failed to install" in caplog.text
    assert "hook API changed" in caplog.text
    reset_instrumentation()


def test_yaml_case_runner_captures_a_langgraph_agent_without_trace(monkeypatch: pytest.MonkeyPatch) -> None:
    """The runner installs adapters from ``config.instrument``: a case agent that only runs a graph, with no
    ``trace()`` of its own, is captured through ``run_cases``. ``instrument=False`` installs nothing."""
    from viewportai.evals import LoadedCase, MemoryFixtureStore, run_cases
    from viewportai.evals import langgraph as adapter
    from viewportai.evals._config import resolve_config
    from viewportai.evals._instrument import reset_instrumentation

    # Start as a fresh process would: no adapter installed, hook not enabled. setenv first so monkeypatch restores
    # the original state (absent included) after the test, whatever the install sets.
    monkeypatch.setenv(adapter.ENV_VAR, "")
    monkeypatch.delenv(adapter.ENV_VAR)
    reset_instrumentation()

    def agent(prompt: str) -> str:
        _, graph = agent_for(
            tool_call("lookup_order", order_id="A-1001"),
            tool_call("issue_refund", order_id="A-1001", amount=42.5),
            reply("Refund R-1001 issued."),
        )
        out = graph.invoke({"messages": [("user", prompt)]})
        return str(out["messages"][-1].content)

    lc = LoadedCase(
        {
            "id": "refund",
            "input": "My order A-1001 arrived damaged.",
            "expect": {
                "tools": {"in_order": ["lookup_order", "issue_refund"]},
                "output": {"contains": "R-1001"},
            },
        },
        "evals/refund.yaml",
        0,
    )

    def run(instrument: bool) -> Any:
        config = resolve_config(agent=agent, instrument=instrument)
        return run_cases([lc], config=config, mode="live", store=MemoryFixtureStore())["verdicts"][0]

    off = run(False)
    assert off["status"] == "fail"
    assert off["runs"][0]["stats"]["tools"] == []

    on = run(True)
    assert on["status"] == "pass", on
    assert on["runs"][0]["stats"]["tools"] == ["lookup_order", "issue_refund"]
    assert on["runs"][0]["stats"]["model_calls"] == 3  # the framework's view replaced the fake's own: no doubles

    # The hook is installed process-wide now; instrument=False still holds per case.
    again = run(False)
    assert again["status"] == "fail"
    assert again["runs"][0]["stats"]["tools"] == []

    # And per trace: trace(instrument=False) captures no framework events, trace() does.
    with trace(fixture=False, allow_empty=True, instrument=False) as t:
        agent("x")
    assert t.tool_names == []
    with trace(fixture=False) as t:
        agent("x")
    assert t.tool_names == ["lookup_order", "issue_refund"]
    reset_instrumentation()


async def test_concurrent_cases_keep_their_own_instrument_scope() -> None:
    """Two cases at once, one capturing and one not: neither scope leaks into the other."""
    import asyncio

    from viewportai.evals import LoadedCase
    from viewportai.evals._run.runner import run_agent_once

    auto_instrument()
    gate = asyncio.Event()

    async def agent(prompt: str) -> str:
        _, graph = agent_for(tool_call("lookup_order", order_id="A-1"), reply("done"))
        await gate.wait()  # both calls are in flight before either graph runs
        out = await graph.ainvoke({"messages": [("user", prompt)]})
        return str(out["messages"][-1].content)

    c = LoadedCase({"id": "c", "input": "hi"}, "evals/c.yaml", 0).case
    on = asyncio.create_task(run_agent_once(c, agent, adapters=["langgraph"]))
    off = asyncio.create_task(run_agent_once(c, agent, adapters=[]))
    await asyncio.sleep(0)
    gate.set()
    tools = [[e["tool_name"] for e in t["events"] if e["type"] == "tool_call"] for t in await asyncio.gather(on, off)]
    assert tools == [["lookup_order"], []]
