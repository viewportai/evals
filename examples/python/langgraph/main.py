"""LangGraph: a tool loop built with StateGraph, captured with zero setup.

``trace()`` installs the LangGraph adapter (a LangChain callback handler), so the graph's model calls, tool calls
and the graph itself (an ``agent`` event) land in the trajectory. ``script(...).langgraph()`` is a chat model that
plays a script, so this runs with no keys.

Run: ``pytest main.py``. TypeScript counterpart: examples/ts/langgraph
"""

from __future__ import annotations

from typing import Any

from langchain_core.tools import tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from viewportai.evals import lte, trace
from viewportai.evals.testing import reply, script, tool_call


# region graph
@tool
def lookup_order(order_id: str) -> dict[str, Any]:
    """Look up an order by id."""
    return {"order_id": order_id, "status": "delivered", "damaged": True}


@tool
def issue_refund(order_id: str, amount: float) -> str:
    """Refund an order."""
    return f"R-{order_id.removeprefix('A-')}"


def build_agent(llm: Any) -> Any:
    model = llm.bind_tools([lookup_order, issue_refund])

    def call_model(state: MessagesState) -> dict[str, Any]:
        return {"messages": [model.invoke(state["messages"])]}

    graph = StateGraph(MessagesState)
    graph.add_node("model", call_model)
    graph.add_node("tools", ToolNode([lookup_order, issue_refund]))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    return graph.compile(name="support")


# endregion graph


# region test
def test_refund_graph() -> None:
    llm = script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 issued."),
    )
    agent = build_agent(llm.langgraph())

    with trace() as t:
        result = agent.invoke({"messages": [("user", "My order A-1001 arrived damaged.")]})

    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
    assert [a.name for a in t.agents] == ["support"]
    assert t.meets({"agents": {"within": {"support": {"model_calls": 3, "tools": {"no_errors": True}}}}})
    assert "R-1001" in result["messages"][-1].content
    llm.assert_consumed()


# endregion test
