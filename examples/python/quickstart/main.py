"""Quickstart: a support agent on the Anthropic Messages API, tested two ways with no keys.

1. In code: ``trace()`` captures what the agent did; plain ``assert`` checks tools, arguments, round trips and cost.
2. As a YAML case (evals/refund-happy-path.yaml), run by the same engine.

The model is a script (``viewportai.evals.testing``), so this runs offline. With a real client, the first run records
the model traffic and every run after replays it.

Run: ``pytest main.py``. TypeScript counterpart: examples/ts/quickstart
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from viewportai.evals import CaseInput, load_cases, lte, resolve_config, run_cases, trace
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call

# region agent
TOOLS = [
    {
        "name": "lookup_order",
        "description": "Look up an order by id",
        "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]},
    },
    {
        "name": "issue_refund",
        "description": "Refund an order",
        "input_schema": {
            "type": "object",
            "properties": {"order_id": {"type": "string"}, "amount": {"type": "number"}},
            "required": ["order_id", "amount"],
        },
    },
]
HANDLERS: dict[str, Any] = {
    "lookup_order": lambda order_id: {"order_id": order_id, "status": "delivered", "total": 42.5, "damaged": True},
    "issue_refund": lambda order_id, amount: {"refund_id": "R-1001"},
}


def support_agent(client: Any) -> Any:
    """A tool-use loop on the Messages API. ``wrap`` makes every model call and tool round trip visible."""
    model = wrap(client)

    def run(prompt: str) -> str:
        messages: list[dict[str, Any]] = [{"role": "user", "content": prompt}]
        while True:
            msg = model.messages.create(model="claude-sonnet-4-6", max_tokens=1024, messages=messages, tools=TOOLS)
            messages.append({"role": "assistant", "content": [b.model_dump() for b in msg.content]})
            uses = [b for b in msg.content if b.type == "tool_use"]
            if not uses:
                return "".join(b.text for b in msg.content if b.type == "text")
            messages.append({
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": u.id, "content": json.dumps(HANDLERS[u.name](**u.input))}
                    for u in uses
                ],
            })  # fmt: skip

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
def test_refunds_a_damaged_order() -> None:
    model = refund_script()
    agent = support_agent(model.anthropic())

    with trace() as t:
        reply_text = agent("My order A-1001 arrived damaged.")

    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
    assert not t.called("delete_account")
    assert len(t.model_calls) == 3
    assert t.usage.cost_usd < 0.01
    assert "R-1001" in reply_text
    model.assert_consumed()


# endregion test


# region yaml
def case_agent(case_input: CaseInput) -> str:
    """The agent every YAML case runs. pyproject.toml registers it for the CLI: ``uv run viewport-evals run``."""
    return support_agent(refund_script().anthropic())(case_input.prompt)


def test_yaml_case() -> None:
    cases = load_cases("evals/*.yaml", cwd=Path(__file__).parent)
    # The model is a script, so there is nothing to record: run live.
    report = run_cases(cases, config=resolve_config(agent=case_agent), mode="live")
    assert report["ok"], report["verdicts"]


# endregion yaml
