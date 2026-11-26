"""LangGraph replay: a production Langfuse trace becomes a regression test with one command. The new version of the
agent runs against the trace's real tool responses, and the test asserts the behavior diff against production.

Run: ``pytest main.py``. TypeScript counterpart: examples/ts/langgraph-replay/main.ts
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Annotated, Any

from langchain_core.tools import InjectedToolCallId
from langchain_core.tools import tool as langchain_tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from viewportai.core import Tool, ToolContext

from viewportai.evals import (
    CaseInput,
    ToolServer,
    import_traces,
    load_cases,
    resolve_config,
    run_cases,
    stub_tools,
    tool,
    tool_server,
    trace,
)
from viewportai.evals.langgraph import ViewportCallbackHandler
from viewportai.evals.testing import reply, script, tool_call

HERE = Path(__file__).parent


# region tools
# The real tools call production systems that tests cannot reach. ``stub_tools`` lets a ``replay: {tools: recorded}``
# run serve them from the imported trace instead; outside such a run they execute as usual.
@tool
async def lookup_order(order_id: str) -> dict[str, Any]:
    """Look up an order: its items, total and refunds. Amounts are in cents."""
    raise ConnectionError("orders-api is not reachable outside production")


@tool
async def issue_refund(order_id: str, amount: int, reason: str) -> dict[str, Any]:
    """Refund part or all of an order to the original card. amount is in cents."""
    raise ConnectionError("payments-api is not reachable outside production")


TOOLS = stub_tools([lookup_order, issue_refund])
# endregion tools


# region agent
async def run_core(t: Tool[Any], args: dict[str, Any], call_id: str) -> str:
    """Run a core tool for LangGraph, with the provider's call id so the trace keeps one tool_call per call."""
    return json.dumps(await t.execute(args, ToolContext(call_id=call_id)))


@langchain_tool("lookup_order", description=lookup_order.description)
async def lookup_order_lc(order_id: str, tool_call_id: Annotated[str, InjectedToolCallId]) -> str:
    return await run_core(TOOLS[0], {"order_id": order_id}, tool_call_id)


@langchain_tool("issue_refund", description=issue_refund.description)
async def issue_refund_lc(
    order_id: str, amount: int, reason: str, tool_call_id: Annotated[str, InjectedToolCallId]
) -> str:
    return await run_core(TOOLS[1], {"order_id": order_id, "amount": amount, "reason": reason}, tool_call_id)


def support_agent(llm: Any) -> Any:
    """The support agent: a LangGraph tool loop over the two tools."""
    lc_tools = [lookup_order_lc, issue_refund_lc]
    model = llm.bind_tools(lc_tools)

    async def call_model(state: MessagesState) -> dict[str, Any]:
        return {"messages": [await model.ainvoke(state["messages"])]}

    graph = StateGraph(MessagesState)
    graph.add_node("model", call_model)
    graph.add_node("tools", ToolNode(lc_tools, handle_tool_errors=True))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    return graph.compile(name="support")


async def ask(llm: Any, prompt: str) -> str:
    result = await support_agent(llm).ainvoke(
        {"messages": [("user", prompt)]}, {"callbacks": [ViewportCallbackHandler()]}
    )
    return str(result["messages"][-1].content)


def new_version() -> Any:
    """The new version of the agent: same plan, a shorter answer. In your project this is a recorded real model."""
    return script(
        tool_call("lookup_order", order_id="LT-4810"),
        tool_call("issue_refund", order_id="LT-4810", amount=5400, reason="Kettle arrived cracked"),
        reply("Refunded $54.00 for the cracked kettle (RE-1)."),
        model="claude-sonnet-4-6",
    )


def regressed_version() -> Any:
    """A prompt change that skipped the lookup and refunded the whole order: the regression to catch."""
    return script(
        tool_call("issue_refund", order_id="LT-4810", amount=8600, reason="Damaged order"),
        reply("I refunded your whole order."),
        model="claude-sonnet-4-6",
    )


# endregion agent


# region import
# One command turned the production trace into this test (run it from this directory):
#
#   uv run viewport-evals import langfuse-export.json --case refund-from-prod --tag golden
#   uv run viewport-evals run --mode rescore --accept     # fill the ~ placeholders from the trace, then review
#
# It wrote evals/refund-from-prod.yaml (prompt, replay: {tools: recorded}, expect.baseline) and its fixture, whose
# run is the trace (source: imported). Online, ``import langfuse:<trace id>`` fetches it with your keys.
# endregion import


# region yaml
def test_imported_case_against_the_new_version() -> None:
    """Tool calls are served from the trace; expect.baseline checks the behavior diff against production (same tools
    and arguments, cost within 20%)."""

    async def agent(case_input: CaseInput) -> str:
        return await ask(new_version().langgraph(), case_input.prompt)

    cases = load_cases("evals/*.yaml", cwd=HERE)
    report = run_cases(cases, config=resolve_config(agent=agent), mode="live")
    assert report["ok"], report["verdicts"]


# endregion yaml


# region diff
def test_diff_catches_a_regression() -> None:
    [prod] = import_traces("langfuse-export.json", cwd=HERE)
    baseline = prod["trajectory"]
    server = ToolServer(baseline)  # serve tool calls from the trace; anything else fails the call
    llm = regressed_version()

    with trace() as t, tool_server(server):
        asyncio.run(ask(llm.langgraph(), "My kettle arrived cracked."))

    d = t.diff(baseline)
    assert [(s["op"], s["tool"]) for s in d["steps"]] == [("removed", "lookup_order"), ("changed", "issue_refund")]
    assert d["steps"][1].get("args") == [
        {"op": "replace", "path": "$.amount", "before": 5400, "after": 8600},
        {"op": "replace", "path": "$.reason", "before": "Kettle arrived cracked", "after": "Damaged order"},
    ]
    # The full refund was never in production, so the stub refused it instead of reaching payments.
    assert [m.tool_name for m in server.misses] == ["issue_refund"]
    llm.assert_consumed()


# endregion diff
