"""Support refund: a tool-use agent on the Anthropic Messages API refunds one damaged item from a tea order.

The tools act on a simulated payments world, so the test checks what the agent did to the money, not just what it
said. Run: ``pytest main.py``. TypeScript counterpart: examples/ts/support-refund
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from viewportai.core import Tool, ToolContext

from viewportai.evals import CaseInput, WorldError, load_cases, resolve_config, run_cases, trace
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call
from viewportai.evals.worlds import payments

# region world
# The payments pack, plus the two support-facing tools the agent gets. A shop's charge carries its order id in the
# idempotency key, so an order maps to exactly one charge.
shop = payments.extend("shop")


def charge_for(state: dict[str, Any], order_id: str) -> dict[str, Any]:
    for charge in state["charges"].values():
        if charge["idempotency_key"] == f"order:{order_id}":
            return charge
    raise WorldError("not_found", f"no order {order_id}")


@shop.tool
def lookup_order(state: dict[str, Any], order_id: str) -> dict[str, Any]:
    """Look up an order: its items, total and what was already refunded. Amounts are in cents."""
    c = charge_for(state, order_id)
    return {"order_id": order_id, "items": c["description"], "total": c["amount"], "refunded": c["amount_refunded"]}


@shop.tool
def issue_refund(state: dict[str, Any], order_id: str, amount: int, reason: str) -> dict[str, Any]:
    """Refund part or all of an order to the card it was paid with. amount is in cents."""
    c = charge_for(state, order_id)
    left = c["amount"] - c["amount_refunded"]
    if amount > left:
        raise WorldError("invalid_argument", f"only {left} cents are left to refund")
    refund_id = f"RE-{len(state['refunds']) + 1}"
    state["refunds"][refund_id] = {"id": refund_id, "charge_id": c["id"], "amount": amount, "reason": reason}
    c["amount_refunded"] += amount
    c["status"] = "refunded" if c["amount_refunded"] == c["amount"] else "partially_refunded"
    return {"refund_id": refund_id, "amount": amount}


# One customer, one paid order: an 86.00 order whose 54.00 kettle arrived cracked.
SEED = {
    "customers": {
        "CU-1": {
            "id": "CU-1",
            "name": "Odile Ferreira",
            "email": "odile@example.com",
            "card": {"brand": "visa", "last4": "4242", "status": "valid"},
        }
    },
    "charges": {
        "CH-1": {
            "id": "CH-1",
            "customer_id": "CU-1",
            "amount": 8600,
            "currency": "usd",
            "description": "Order LT-4810: cast iron kettle 5400, oolong sampler 3200",
            "idempotency_key": "order:LT-4810",
            "status": "succeeded",
            "amount_refunded": 0,
        }
    },
}
# endregion world

# region agent
SYSTEM = "You are Larkspur Tea's support agent. Look the order up before refunding, and refund only what was damaged."


async def support_agent(client: Any, tools: tuple[Tool[Any], ...], prompt: str) -> str:
    """A plain tool-use loop. ``wrap`` records every model call; the world's tools record every tool call."""
    model = wrap(client)
    by_name = {t.name: t for t in tools}
    specs = [{"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in tools]
    messages: list[dict[str, Any]] = [{"role": "user", "content": prompt}]
    while True:
        msg = await model.messages.create(
            model="claude-sonnet-4-6", max_tokens=1024, system=SYSTEM, messages=messages, tools=specs
        )
        messages.append({"role": "assistant", "content": [b.model_dump() for b in msg.content]})
        uses = [b for b in msg.content if b.type == "tool_use"]
        if not uses:
            return "".join(b.text for b in msg.content if b.type == "text")
        results: list[dict[str, Any]] = []
        for u in uses:
            try:
                out = await by_name[u.name].execute(u.input, ToolContext(call_id=u.id))
                results.append({"type": "tool_result", "tool_use_id": u.id, "content": json.dumps(out)})
            except WorldError as err:  # a domain error goes to the model; a bug in a tool fails the test
                results.append({"type": "tool_result", "tool_use_id": u.id, "content": str(err), "is_error": True})
        messages.append({"role": "user", "content": results})


def refund_script() -> Any:
    """What the model says. In your project this is a recording of the real model, replayed in CI."""
    return script(
        tool_call("lookup_order", order_id="LT-4810"),
        tool_call("issue_refund", order_id="LT-4810", amount=5400, reason="Kettle arrived cracked"),
        reply("I'm sorry about the kettle. Refund RE-1 for $54.00 is on its way to your Visa ending 4242."),
        model="claude-sonnet-4-6",
    )


# endregion agent


# region test
async def test_refunds_the_cracked_kettle_not_the_whole_order() -> None:
    model = refund_script()
    world = shop.create(SEED)

    async with trace() as t:
        t.output = await support_agent(
            model.async_anthropic(), world.tools, "My order LT-4810 came with a cracked kettle."
        )

    # What changed in the world: one refund for the kettle, and the charge is only partly refunded.
    assert world.changed == ["$.charges['CH-1'].amount_refunded", "$.charges['CH-1'].status", "$.refunds['RE-1']"]
    assert world.state["charges"]["CH-1"]["status"] == "partially_refunded"
    assert world.state["refunds"]["RE-1"]["amount"] == 5400

    # Guard rules: never charge the customer again, and stay within a turn and cost budget.
    assert not t.called("create_charge")
    assert len(t.model_calls) <= 4
    assert t.meets({"budget": {"tokens": 3000, "cost_usd": 0.02}})

    # What it said.
    assert "$54.00" in t.output

    # Order matters here: the refund amount comes from the lookup, so the lookup must come first.
    assert t.tool_names == ["lookup_order", "issue_refund"]
    model.assert_consumed()


# endregion test


# region yaml
def test_yaml_case() -> None:
    """The same expectations as evals/refunds.yaml. The runner makes a fresh ``shop`` per run from the case's seed and
    hands it to the agent as ``case_input.worlds["shop"]``."""

    async def agent(case_input: CaseInput) -> str:
        tools = case_input.worlds["shop"].tools
        return await support_agent(refund_script().async_anthropic(), tools, case_input.prompt)

    cases = load_cases("evals/*.yaml", cwd=Path(__file__).parent)
    # The model is a script, so there is nothing to record: run live.
    report = run_cases(cases, config=resolve_config(agent=agent, worlds={"shop": shop}), mode="live")
    assert report["ok"], report["verdicts"]


# endregion yaml
