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
