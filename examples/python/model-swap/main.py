"""Model swap: before moving a support agent from claude-sonnet-4-6 to the cheaper claude-haiku-4-5, run the same suite
on both and compare pass rate, cost and latency side by side.

Each case runs three times and must pass two of them (``pass_threshold``), so one lucky run does not qualify a model.
Here the cheaper model refunds the whole order in two runs of three, so it does not qualify.
Run: ``pytest main.py``. TypeScript counterpart: examples/ts/model-swap
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any

from viewportai.core import Tool, ToolContext

from viewportai.evals import CaseInput, WorldError, load_cases, models_table, resolve_config, run_cases
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call
from viewportai.evals.worlds import payments

# region world
# A shop on the payments pack: look an order up, refund part of it. Orders map to charges by idempotency key.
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
def issue_refund(state: dict[str, Any], order_id: str, amount: int) -> dict[str, Any]:
    """Refund part or all of an order. amount is in cents."""
    c = charge_for(state, order_id)
    if amount > c["amount"] - c["amount_refunded"]:
        raise WorldError("invalid_argument", "more than is left")
    refund_id = f"RE-{len(state['refunds']) + 1}"
    state["refunds"][refund_id] = {"id": refund_id, "charge_id": c["id"], "amount": amount, "reason": None}
    c["amount_refunded"] += amount
    return {"refund_id": refund_id, "amount": amount}


# endregion world


# region agent
async def support_agent(client: Any, model: str, tools: tuple[Tool[Any], ...], prompt: str) -> str:
    """A plain tool-use loop; the model name comes from the run (``case_input.model``)."""
    llm = wrap(client)
    by_name = {t.name: t for t in tools}
    specs = [{"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in tools]
    messages: list[dict[str, Any]] = [{"role": "user", "content": prompt}]
    while True:
        msg = await llm.messages.create(model=model, max_tokens=1024, messages=messages, tools=specs)
        messages.append({"role": "assistant", "content": [b.model_dump() for b in msg.content]})
        uses = [b for b in msg.content if b.type == "tool_use"]
        if not uses:
            return "".join(b.text for b in msg.content if b.type == "text")
        results: list[dict[str, Any]] = []
        for u in uses:
            try:
                out = await by_name[u.name].execute(u.input, ToolContext(call_id=u.id))
                results.append({"type": "tool_result", "tool_use_id": u.id, "content": json.dumps(out)})
            except WorldError as err:
                results.append({"type": "tool_result", "tool_use_id": u.id, "content": str(err), "is_error": True})
        messages.append({"role": "user", "content": results})


def scripted_model(model: str, case_id: str, run: int) -> Any:
    """What each model says, per case. In your project these are recordings of the real models (one fixture per model:
    ``<case>.<model>.fixture.json``). The cheaper model refunds the whole order in two runs of three."""
    haiku = "haiku" in model
    usage = {"input_tokens": 900, "output_tokens": 60} if haiku else {"input_tokens": 1000, "output_tokens": 80}
    if case_id == "where-is-my-order":
        return script(
            tool_call("lookup_order", order_id="LT-4810", usage=usage),
            reply("Order LT-4810 shipped yesterday.", usage=usage),
            model=model,
        )
    amount = 8600 if haiku and run % 3 != 0 else 5400
    return script(
        tool_call("lookup_order", order_id="LT-4810", usage=usage),
        tool_call("issue_refund", order_id="LT-4810", amount=amount, usage=usage),
        reply(f"Refund of ${amount // 100} is on its way.", usage=usage),
        model=model,
    )


def make_agent() -> Any:
    """The agent the runner calls: a fresh scripted model per run, chosen by ``case_input.model``."""
    runs: Counter[tuple[str, str]] = Counter()

    async def agent(case_input: CaseInput) -> str:
        model = case_input.model or "claude-sonnet-4-6"
        runs[model, case_input.case_id] += 1
        client = scripted_model(model, case_input.case_id, runs[model, case_input.case_id]).async_anthropic()
        return await support_agent(client, model, case_input.worlds["shop"].tools, case_input.prompt)

    return agent


# endregion agent

# region config
# pyproject.toml in your project: the matrix lives in `models` (or `viewport-evals run --model a,b`).
#
#   [tool.viewport.evals]
#   models = ["claude-sonnet-4-6", "claude-haiku-4-5"]
MODELS = ["claude-sonnet-4-6", "claude-haiku-4-5"]
# endregion config


# region test
def test_the_cheaper_model_does_not_qualify_it_over_refunds() -> None:
    cases = load_cases("evals/*.yaml", cwd=Path(__file__).parent)
    config = resolve_config(agent=make_agent(), worlds={"shop": shop}, models=MODELS)
    report = run_cases(cases, config=config, mode="live")  # the models are scripts: nothing to record

    print("\n".join(models_table(report["models"])))
    assert [(r["model"], r["pass_rate"]) for r in report["models"]] == [
        ("claude-sonnet-4-6", 1),
        ("claude-haiku-4-5", 0.5),
    ]
    haiku = next(v for v in report["verdicts"] if v["model"] == "claude-haiku-4-5" and v["id"] == "partial-refund")
    assert haiku["status"] == "fail"
    # Two of three runs must pass; after two failures that is out of reach, so the third run is skipped.
    assert (haiku["passes"], haiku["required"]) == (0, 2)
    assert not report["ok"]  # in CI this run fails: do not switch yet


def test_model_narrows_the_matrix_the_way_the_cli_flag_does() -> None:
    cases = load_cases("evals/*.yaml", cwd=Path(__file__).parent)
    config = resolve_config(agent=make_agent(), worlds={"shop": shop}, models=MODELS)
    # viewport-evals run --model claude-sonnet-4-6
    report = run_cases(cases, config=config, mode="live", models=["claude-sonnet-4-6"])
    assert report["ok"]
    assert [(v["id"], v["model"], v["status"]) for v in report["verdicts"]] == [
        ("partial-refund", "claude-sonnet-4-6", "pass"),
        ("where-is-my-order", "claude-sonnet-4-6", "pass"),
    ]


# endregion test
