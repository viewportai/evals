"""Matchers: one plain-data language for ``t.called``, ``t.meets`` and YAML ``expect:``. Runs with no keys.

TypeScript counterpart: examples/ts/matchers/main.ts
"""

import json

from anthropic import Anthropic

from viewportai.evals import any_of, lte, regex, trace
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call

# region agent
TOOLS = [
    {"name": "lookup_order", "description": "Look up an order", "input_schema": {"type": "object"}},
    {"name": "issue_refund", "description": "Refund an order", "input_schema": {"type": "object"}},
]
RESULTS = {
    "lookup_order": {"status": "delivered", "total": 42.5},
    "issue_refund": {"refund_id": "R-1001", "status": "issued"},
}


def support_agent(client: Anthropic, prompt: str) -> str:
    """A tool-use loop on the Messages API. ``wrap`` makes every model call and tool call visible."""
    model = wrap(client)
    messages: list[dict[str, object]] = [{"role": "user", "content": prompt}]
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


# endregion agent

model = script(
    tool_call("lookup_order", order_id="A-1001"),
    tool_call("issue_refund", order_id="A-1001", amount=42.5, reason="Damaged on arrival"),
    reply("Refund R-1001 for $42.50 is on its way."),
    model="claude-sonnet-4-6",
)
# region trace
with trace() as t:
    t.output = support_agent(model.anthropic(), "My order A-1001 arrived damaged.")
# endregion trace

# region called
# Plain values match by equality, dicts match partially, helpers build operator objects.
assert t.called("issue_refund", order_id="A-1001")
assert t.called("issue_refund", order_id=regex(r"^A-\d+$"), amount=lte(100))
assert t.called("lookup_order", order_id=any_of("A-1001", "A-2002"))
assert not t.called("issue_refund", amount=lte(10))
assert not t.called("delete_account")
# endregion called

# region meets
# The full ``expect:`` shape, inline. Helpers and literal operator dicts are the same document.
check = t.meets(
    {
        "tools": {
            "exactly": ["lookup_order", "issue_refund"],
            "no_errors": True,
            "calls": [
                {
                    "tool_name": "issue_refund",
                    "args": {"amount": {"gt": 0, "lte": 100}, "reason": {"icontains": "damaged"}},
                    "which": "all",
                }
            ],
        },
        "model_calls": {"max": 3},
        "budget": {"tokens": 2000, "cost_usd": 0.01},
        "output": [{"contains": "R-1001"}, {"not": {"icontains": "sorry"}}],
    }
)
assert check, check
# endregion meets

# region failure
# A failed check is falsy and its repr explains it, so a bare ``assert`` prints why.
miss = t.meets({"tools": {"exactly": ["lookup_order"]}, "model_calls": 2})
assert not miss
print(miss)
# tools.exactly: expected exactly lookup_order; got lookup_order > issue_refund
# model_calls: expected exactly 2 model calls; got 3
# endregion failure
model.assert_consumed()
