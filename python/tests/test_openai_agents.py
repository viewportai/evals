from __future__ import annotations

import pytest
from agents import Agent, RunConfig, Runner, function_tool

from viewportai.evals import trace
from viewportai.evals.openai_agents import auto_instrument
from viewportai.evals.testing import reply, script, tool_call


@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order."""
    return f"{order_id}: damaged"


@function_tool
def issue_refund(order_id: str, amount: float) -> str:
    """Refund an order."""
    if amount > 100:
        raise ValueError("over the limit")
    return f"R-{order_id[2:]}"


@pytest.fixture(autouse=True)
def _instrumented() -> None:
    auto_instrument()


async def test_agent_run_is_captured() -> None:
    s = script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 issued."),
    )
    agent = Agent(name="support", model=s.openai_agents(), tools=[lookup_order, issue_refund])
    with trace(fixture=False) as t:
        result = await Runner.run(agent, "My order A-1001 arrived damaged.", run_config=RunConfig(workflow_name="t"))
        t.output = result.final_output
    s.assert_consumed()
    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=42.5)
    assert t.tool_calls[1].result == "R-1001"
    assert len(t.model_calls) == 3
    assert [a.name for a in t.agents] == ["support"]
    assert t.within("support").tool_names == ["lookup_order", "issue_refund"]


async def test_streamed_run_and_tool_error() -> None:
    s = script(tool_call("issue_refund", order_id="A-1", amount=500), reply("Escalated."))
    agent = Agent(name="support", model=s.openai_agents(), tools=[issue_refund])
    with trace(fixture=False) as t:
        run = Runner.run_streamed(agent, "refund 500")
        async for _ in run.stream_events():
            pass
    assert t.tool_names == ["issue_refund"]
    assert t.tool_calls[0].error is not None
    assert len(t.model_calls) == 2
