"""OpenAI Agents SDK: an agent with function tools, captured with zero setup.

``trace()`` adds Viewport's TracingProcessor next to your own, so agent, model (response or generation), function
and handoff spans become trajectory events. ``script(...).openai_agents()`` is a ``Model`` that plays a script, so
this runs with no keys.

Run: ``pytest main.py``. TypeScript counterpart: examples/ts/openai-agents
"""

from __future__ import annotations

from agents import Agent, Runner, function_tool

from viewportai.evals import lte, trace
from viewportai.evals.testing import reply, script, tool_call


# region agent
@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order by id."""
    return f"{order_id}: delivered, damaged"


@function_tool
def issue_refund(order_id: str, amount: float) -> str:
    """Refund an order."""
    return f"R-{order_id.removeprefix('A-')}"


# endregion agent


# region test
async def test_refund_agent() -> None:
    model = script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 issued."),
    )
    agent = Agent(name="support", model=model.openai_agents(), tools=[lookup_order, issue_refund])

    with trace() as t:
        result = await Runner.run(agent, "My order A-1001 arrived damaged.")

    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
    assert t.within("support").tool_names == ["lookup_order", "issue_refund"]
    assert len(t.model_calls) == 3
    assert "R-1001" in result.final_output
    model.assert_consumed()


# endregion test
