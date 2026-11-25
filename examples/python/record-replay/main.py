"""Record once, replay offline: a YAML case recorded against a model server, then replayed with the server gone.

The "provider" here is a scripted model served over real HTTP on 127.0.0.1, so the example needs no keys; with a
real provider the flow is identical and no extra host is needed.

TypeScript counterpart: examples/ts/record-replay/main.ts
"""

import json

from anthropic import Anthropic

from viewportai.evals import MemoryFixtureStore, parse_case_file, resolve_config, run_cases
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call

# region agent
TOOLS = [
    {"name": "lookup_order", "description": "Look up an order", "input_schema": {"type": "object"}},
    {"name": "issue_refund", "description": "Refund an order", "input_schema": {"type": "object"}},
]
RESULTS = {"lookup_order": {"status": "delivered", "total": 42.5}, "issue_refund": {"refund_id": "R-1001"}}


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


# region setup
server = script(
    tool_call("lookup_order", order_id="A-1001"),
    tool_call("issue_refund", order_id="A-1001", amount=42.5),
    reply("Refund R-1001 for $42.50 is on its way."),
    model="claude-sonnet-4-6",
).serve()
client = Anthropic(api_key="fake", base_url=server.url, max_retries=0)

cases = parse_case_file(
    """
id: refund-happy-path
input: "My order A-1001 arrived damaged."
expect:
  tools: { exactly: [lookup_order, issue_refund] }
  model_calls: 3
  output: { contains: R-1001 }
""",
    "evals/refund-happy-path.yaml",
)
config = resolve_config(
    agent=lambda case_input: support_agent(client, case_input.prompt),
    # Model provider hosts are recorded by default. The local stand-in is not one, so add it.
    replay={"hosts": ["127.0.0.1"]},
)
store = MemoryFixtureStore()  # the default store writes evals/__fixtures__/<id>.fixture.json
# endregion setup

# region record
recorded = run_cases(cases, config=config, store=store, mode="record")
assert recorded["verdicts"][0]["status"] == "pass"
assert recorded["recorded"] == 1
[(path, fixture)] = store.files.items()
assert path == "evals/__fixtures__/refund-happy-path.fixture.json"
assert len(fixture["runs"][0]["exchanges"]) == 3  # three model round trips, stored as HTTP exchanges
# endregion record

# region replay
server.close()  # nothing answers on that port any more
replayed = run_cases(cases, config=config, store=store, mode="replay", ci=True)
assert replayed["verdicts"][0]["status"] == "pass"  # the agent ran for real; the model was the recording
assert replayed["recorded"] == 0
# endregion replay

# region rescore
# New expectations on the stored trajectory, without running the agent at all.
stricter = parse_case_file(
    """
id: refund-happy-path
input: "My order A-1001 arrived damaged."
expect:
  model_calls: { max: 2 }
""",
    "evals/refund-happy-path.yaml",
)
rescored = run_cases(stricter, config=config, store=store, mode="rescore")
assert rescored["verdicts"][0]["status"] == "fail"
print("\n".join(f"{a['name']}: {a['message']}" for a in rescored["verdicts"][0]["runs"][0]["assertions"]))
# model_calls: expected <= 2 model calls; got 3
# endregion rescore
