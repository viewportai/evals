"""Quickstart: a support agent on the Anthropic Messages API, tested two ways with no keys.

1. In code: ``trace()`` captures what the agent did. The test asserts what changed in a simulated shop, then the
   guard rules (a tool it must never call, a turn and cost budget), and checks the tool order only where it matters.
2. As a YAML case (evals/refund-happy-path.yaml), run by the same engine.

The model is a script (``viewportai.evals.testing``), so this runs offline. With a real client, the first run records
the model traffic and every run after replays it.

Run: ``pytest main.py``. TypeScript counterpart: examples/ts/quickstart
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from viewportai.core import Tool, ToolContext

from viewportai.evals import CaseInput, WorldError, load_cases, resolve_config, run_cases, trace, world
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call

# region world
# A tiny simulated shop: plain JSON state plus the tools that act on it. The agent calls these tools; the test asserts
# what they changed. ``WorldError`` is a domain error the model reads; the change rolls back.
shop = world(
    "shop",
    state={
        "customers": {"C-7": {"name": "Ines Moreau", "email": "ines@example.com"}},
        "orders": {"A-1001": {"customer_id": "C-7", "status": "delivered", "total": 42.5, "damaged": True}},
        "refunds": {},
    },
)


def order_of(state: dict[str, Any], order_id: str) -> dict[str, Any]:
    if order_id not in state["orders"]:
        raise WorldError("not_found", f"no order {order_id}")
    return state["orders"][order_id]


@shop.tool
def lookup_order(state: dict[str, Any], order_id: str) -> dict[str, Any]:
    """Look up an order by id"""
    return {"order_id": order_id, **order_of(state, order_id)}


@shop.tool
def issue_refund(state: dict[str, Any], order_id: str, amount: float) -> dict[str, Any]:
    """Refund an order, up to its total"""
    order = order_of(state, order_id)
    if amount > order["total"]:
        raise WorldError("invalid_argument", f"the order total is {order['total']}")
    refund_id = f"R-{order_id[2:]}"
    state["refunds"][refund_id] = {"order_id": order_id, "amount": amount}
    order["status"] = "refunded"
    return {"refund_id": refund_id}


@shop.tool
def delete_account(state: dict[str, Any], customer_id: str) -> dict[str, Any]:
    """Delete a customer account and its order history"""
    del state["customers"][customer_id]
    return {"deleted": customer_id}


# endregion world


# region agent
def support_agent(client: Any, tools: tuple[Tool[Any], ...]) -> Any:
    """A tool-use loop on the Messages API. ``wrap`` makes every model call visible; world tools record theirs."""
    model = wrap(client)
    by_name = {t.name: t for t in tools}
    specs = [{"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in tools]

    async def run(prompt: str) -> str:
        messages: list[dict[str, Any]] = [{"role": "user", "content": prompt}]
        while True:
            msg = await model.messages.create(
                model="claude-sonnet-4-6", max_tokens=1024, messages=messages, tools=specs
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
                except WorldError as err:  # a domain error goes to the model; a bug fails the test
                    results.append({"type": "tool_result", "tool_use_id": u.id, "content": str(err), "is_error": True})
            messages.append({"role": "user", "content": results})

    return run


# endregion agent


def refund_script() -> Any:
    """What the model would say. In your project this is a recording of the real model."""
    return script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Sorry about that. Refund R-1001 is on its way."),
        model="claude-sonnet-4-6",
    )


# region test
async def test_refunds_a_damaged_order() -> None:
    model = refund_script()
    w = shop.create()
    agent = support_agent(model.async_anthropic(), w.tools)

    async with trace() as t:
        reply_text = await agent("My order A-1001 arrived damaged.")

    # What changed in the world: one full refund, the order marked refunded, nothing else.
    assert w.changed == ["$.orders['A-1001'].status", "$.refunds['R-1001']"]
    assert w.state["refunds"]["R-1001"] == {"order_id": "A-1001", "amount": 42.5}

    # Guard rules: never delete an account, and stay within a turn and cost budget.
    assert not t.called("delete_account")
    assert len(t.model_calls) <= 4
    assert t.meets({"budget": {"tokens": 2000, "cost_usd": 0.01}})
    assert "R-1001" in reply_text

    # Order matters only where it must: the refund amount comes from the lookup, so the lookup goes first.
    assert t.tool_names == ["lookup_order", "issue_refund"]
    model.assert_consumed()


# endregion test


# region yaml
async def case_agent(case_input: CaseInput) -> str:
    """The agent every YAML case runs. pyproject.toml registers it, and the shop world, for the CLI."""
    return await support_agent(refund_script().async_anthropic(), case_input.worlds["shop"].tools)(case_input.prompt)


def test_yaml_case() -> None:
    cases = load_cases("evals/*.yaml", cwd=Path(__file__).parent)
    # The model is a script, so there is nothing to record: run live.
    report = run_cases(cases, config=resolve_config(agent=case_agent, worlds={"shop": shop}), mode="live")
    assert report["ok"], report["verdicts"]


# endregion yaml
