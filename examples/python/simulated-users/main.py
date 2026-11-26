"""Simulated users: a turn producer plays the customer, writing each next message from the conversation so far.

The same producer drives a conversation in code (``converse``) and the turns after a YAML case's prompt
(``run_cases(user=...)``).

TypeScript counterpart: examples/ts/simulated-users/main.ts
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from typing import Any

from viewportai.evals import CaseInput, MemoryFixtureStore, converse, parse_case_file, resolve_config, run_cases, trace
from viewportai.evals.anthropic import wrap
from viewportai.evals.simulate import Conversation
from viewportai.evals.testing import reply, script, tool_call

# region agent
TOOLS = [
    {"name": "lookup_order", "description": "Look up an order", "input_schema": {"type": "object"}},
    {"name": "issue_refund", "description": "Refund an order", "input_schema": {"type": "object"}},
]


def support_agent() -> Callable[[str], Awaitable[str]]:
    """A support agent that keeps its conversation across turns. The model is scripted: it asks for the order id,
    then refunds."""
    model = script(
        reply("Sorry to hear that. What is the order number?"),
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 for $42.50 is on its way."),
        model="claude-sonnet-4-6",
    )
    client = wrap(model.async_anthropic())
    messages: list[dict[str, Any]] = []

    async def answer(text: str) -> str:
        messages.append({"role": "user", "content": text})
        while True:
            msg = await client.messages.create(
                model="claude-sonnet-4-6", max_tokens=1024, messages=messages, tools=TOOLS
            )
            messages.append({"role": "assistant", "content": msg.content})
            uses = [b for b in msg.content if b.type == "tool_use"]
            if not uses:
                return "".join(b.text for b in msg.content if b.type == "text")
            messages.append(
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": u.id, "content": json.dumps({"ok": True})} for u in uses
                    ],
                }
            )

    return answer


# endregion agent


# region producer
# A scripted customer: opens with the problem, answers the question, stops once the refund is confirmed.
# For an LLM persona, adapt an openevals simulated user with openevals_user(...), or ask any simulator in here.
def customer(c: Conversation) -> str | None:
    if c.turn == 0:
        return "My kettle arrived damaged."
    if c.last_reply and "order number" in c.last_reply:
        return "It's A-1001."
    return None


# endregion producer


# region converse
async def main() -> None:
    async with trace() as t:
        await converse(support_agent(), customer)

    assert t.tool_names == ["lookup_order", "issue_refund"]
    said = [e.content for e in t.events if e.type == "message"]  # recorded with attributes.simulated: true
    assert said == ["My kettle arrived damaged.", "It's A-1001."]


asyncio.run(main())
# endregion converse


# region cases
# In a case, the producer writes the turns after the case's own prompt (here it skips turn 0, which the case has).
def follow_up(c: Conversation) -> str | None:
    return "It's A-1001." if c.last_reply and "order number" in c.last_reply else None


cases = parse_case_file(
    """
id: refund-after-a-question
input: "My kettle arrived damaged."
expect:
  tools: { exactly: [lookup_order, issue_refund] }
  output: { contains: R-1001 }
""",
    "evals/refund-after-a-question.yaml",
)


async def agent(case_input: CaseInput) -> str:
    # One agent per run, kept in `session` across the turns.
    answer = case_input.session.setdefault("agent", support_agent())
    return await answer(case_input.prompt)


report = run_cases(cases, config=resolve_config(agent=agent), store=MemoryFixtureStore(), mode="live", user=follow_up)
assert report["verdicts"][0]["status"] == "pass", report["verdicts"][0]
# endregion cases
