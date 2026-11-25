"""YAML cases from code: load a suite, run it against a registered agent, read the report.

The CLI (``viewport-evals run``) and the pytest plugin (YAML files collected as tests) do exactly this.

TypeScript counterpart: examples/ts/yaml-cases/main.ts
"""

import json
import re
from pathlib import Path

from anthropic import Anthropic

from viewportai.evals import CaseInput, MemoryFixtureStore, load_cases, resolve_config, run_cases
from viewportai.evals.anthropic import wrap
from viewportai.evals.reporters import verdict_lines
from viewportai.evals.testing import reply, script, tool_call

# region agent
TOOLS = [
    {"name": "lookup_order", "description": "Look up an order", "input_schema": {"type": "object"}},
    {"name": "issue_refund", "description": "Refund an order", "input_schema": {"type": "object"}},
]
RESULTS = {"lookup_order": {"status": "delivered", "total": 42.5}, "issue_refund": {"refund_id": "R-1001"}}


def support_agent(client: Anthropic, messages: list[dict[str, object]]) -> str:
    """A tool-use loop on the Messages API. ``wrap`` makes every model call and tool call visible."""
    model = wrap(client)
    while True:
        msg = model.messages.create(model="claude-sonnet-4-6", max_tokens=1024, messages=messages, tools=TOOLS)
        messages.append({"role": "assistant", "content": msg.content})
        uses = [b for b in msg.content if b.type == "tool_use"]
        if not uses:
            return "".join(b.text for b in msg.content if b.type == "text")
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": u.id, "content": json.dumps(RESULTS[u.name])} for u in uses
                ],
            }
        )


def fake_model(prompt: str) -> Anthropic:
    """Stands in for the model: asks for an order id until it sees one, then looks it up and refunds it."""
    if re.search(r"A-\d+", prompt):
        return script(
            tool_call("lookup_order", order_id="A-1001"),
            tool_call("issue_refund", order_id="A-1001", amount=42.5),
            reply("Refund R-1001 for $42.50 is on its way."),
            model="claude-sonnet-4-6",
        ).anthropic()
    return script(reply("Sorry to hear that. What is the order number?"), model="claude-sonnet-4-6").anthropic()


# endregion agent


# region case-input
# The registered agent runs once per turn. ``session`` persists across the turns of one run.
def agent(case_input: CaseInput) -> str:
    messages = case_input.session.setdefault("messages", [])
    messages.append({"role": "user", "content": case_input.prompt})
    return support_agent(fake_model(case_input.prompt), messages)


# endregion case-input

# region run
cases = load_cases("evals/**/*.yaml", cwd=Path(__file__).parent)
config = resolve_config(agent=agent)
report = run_cases(cases, config=config, store=MemoryFixtureStore(), mode="auto")

for v in report["verdicts"]:
    print("\n".join(verdict_lines(v)))
# PASS damaged-order  ...
# PASS asks-for-the-order  ...
assert report["ok"]
assert report["verdicts"][0]["tags"] == ["refunds", "golden"]  # suite tags union with the case's
# endregion run
