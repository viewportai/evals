from __future__ import annotations

import pytest
from agents import Agent, RunConfig, Runner, function_tool

from viewportai.evals import trace
from viewportai.evals.openai_agents import auto_instrument
from viewportai.evals.testing import fake_tool, reply, script, tool_call
from viewportai.evals.worlds import payments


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


async def test_function_tool_calling_a_world_tool_counts_once() -> None:
    card = {"brand": "visa", "last4": "4242", "status": "valid"}
    w = payments.create(
        {"customers": {"cus_1": {"id": "cus_1", "name": "Ada", "email": "ada@example.com", "card": card}}}
    )

    @function_tool
    async def create_charge(customer_id: str, amount: int, currency: str, idempotency_key: str) -> object:
        """Charge a customer."""
        args = {"customer_id": customer_id, "amount": amount, "currency": currency, "idempotency_key": idempotency_key}
        return await w.tool("create_charge").execute(args)

    s = script(
        tool_call("create_charge", customer_id="cus_1", amount=500, currency="usd", idempotency_key="k1"),
        reply("Charged."),
    )
    agent = Agent(name="billing", model=s.openai_agents(), tools=[create_charge])
    with trace(fixture=False) as t:
        t.output = (await Runner.run(agent, "Charge Ada 5 dollars")).final_output
    assert t.tool_names == ["create_charge"]
    call = t.tool_calls[0]
    assert call.parent_id == t.agents[0].id
    assert t.within("billing").tool_names == ["create_charge"]
    events = t.to_trajectory().model_dump(exclude_none=True)["events"]
    changes = [e for e in events if e["type"] == "world_change"]
    assert len(changes) == 1
    assert changes[0]["parent_id"] == call.id
    assert changes[0]["tool_call_id"] == call.id
    assert w.changed == ["$.charges['CH-1']"]


async def test_sync_world_and_fake_tools_run_inside_an_async_agent() -> None:
    w = payments.create({"customers": {"cus_1": {"id": "cus_1", "name": "Ada", "email": "ada@example.com"}}})
    notify = fake_tool("notify", handler=lambda args: f"sent to {args['to']}")

    @function_tool
    async def get_customer(customer_id: str) -> object:
        """Get a customer (a sync world handler, driven through execute)."""
        return await w.tool("get_customer").execute({"customer_id": customer_id})

    @function_tool
    async def send_notice(to: str) -> object:
        """Notify (a sync fake tool, driven through execute)."""
        return await notify.execute({"to": to})

    s = script(tool_call("get_customer", customer_id="cus_1"), tool_call("send_notice", to="ada"), reply("Done."))
    agent = Agent(name="ops", model=s.openai_agents(), tools=[get_customer, send_notice])
    with trace(fixture=False) as t:
        t.output = (await Runner.run(agent, "Look up Ada and notify her")).final_output
    assert t.output == "Done."
    assert t.tool_names == ["get_customer", "notify", "send_notice"]
    assert t.tool_calls[0].result == {"id": "cus_1", "name": "Ada", "email": "ada@example.com"}
    assert notify.calls[0].args == {"to": "ada"}
    assert t.tool_calls[1].result == "sent to ada"
