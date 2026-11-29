# Viewport Evals

[![ci](https://github.com/viewportai/evals/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/viewportai/evals/actions/workflows/ci.yml)

Tests for agents that act: assert what your agent did, step by step, offline in pytest and vitest, for teams shipping
agents in Python or TypeScript.

## What it does

Test the world, not the path. An agent's exact tool sequence can change when you edit a prompt or swap a model,
and a test that pins it then breaks while the agent still does the right thing. Viewport Evals asserts what the agent changed in the world and
the rules it must never break: a tool it must never call, an approval before every side effect, a turn and cost
budget. It names the exact step that broke a rule.

Here an agent sends a campaign to two audiences through an approval gate with a bug: the gate asks a human once per
run, not once per send. The final answer, "Sent to both audiences.", reads fine, and a test on the output passes.
The agent is a Vercel AI SDK loop in TypeScript and a LangGraph graph in Python; the model is a script, so both run
with no keys.

<!-- include: examples/ts/approval-gate/main.ts -->
```ts
import { defineWorld, emit, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

// The world the agent acts on. A send lands here, so the test sees who got the campaign.
const world = defineWorld({ name: "campaigns", state: { sends: {} as Record<string, { status: string }> } })
  .tool(
    "send_campaign",
    { input_schema: { type: "object", properties: { audience: { type: "string" } }, required: ["audience"] } },
    (state, { audience }) => {
      state.sends[audience] = { status: "sent" };
      return "sent";
    },
  )
  .create();

// A hand-rolled approval gate with a bug: it asks a human once per run, not once per send.
let asked = false;
const tools = {
  send_campaign: tool({
    description: "Send the campaign to one audience",
    inputSchema: z.object({ audience: z.string() }),
    execute: async (args, { toolCallId }) => {
      if (!asked) emit({ type: "approval", decision: "ask", status: "approved", call_id: toolCallId });
      asked = true;
      return world.tool("send_campaign").execute(args, { callId: toolCallId });
    },
  }),
};

// The model sends to two audiences. Its answer reads fine.
const model = script(
  toolCall("send_campaign", { audience: "spring-regulars" }),
  toolCall("send_campaign", { audience: "lapsed-riders" }),
  reply("Sent to both audiences."),
  { model: "claude-sonnet-4-6" },
);
const t = await trace(() =>
  generateText({ model: model.aiSdk(), tools, prompt: "Send the spring campaign.", stopWhen: stepCountIs(10) }),
);

// What changed in the world.
console.log("world changed:", world.changed.join(", "));

// Guard rules: an approval before every send, and a turn and cost budget.
const check = await t.meets({
  invariants: [
    {
      name: "approval before any send",
      each: { tool: "send_campaign" },
      after: { approval: { status: ["approved"] } },
      same: "$.call_id",
    },
  ],
  model_calls: { max: 4 },
  budget: { tokens: 2000, cost_usd: 0.01 },
});
for (const a of check.assertions) console.log(a.passed ? "pass" : "FAIL", `${a.name}: ${a.message}`);
```

<!-- include: examples/python/approval-gate/main.py -->
```python
import asyncio
from typing import Annotated, Any

from langchain_core.tools import InjectedToolCallId, tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from viewportai.core import ToolContext, emit

from viewportai.evals import trace, world
from viewportai.evals.testing import reply, script, tool_call

# The world the agent acts on. A send lands here, so the test sees who got the campaign.
campaigns = world("campaigns", state={"sends": {}})


@campaigns.tool(name="send_campaign")
def deliver(state: dict[str, Any], audience: str) -> str:
    state["sends"][audience] = {"status": "sent"}
    return "sent"


w = campaigns.create()

# A hand-rolled approval gate with a bug: it asks a human once per run, not once per send.
asked: list[str] = []


@tool
async def send_campaign(audience: str, call_id: Annotated[str, InjectedToolCallId]) -> Any:
    """Send the campaign to one audience."""
    if not asked:
        emit({"type": "approval", "decision": "ask", "status": "approved", "call_id": call_id})
    asked.append(call_id)
    return await w.tool("send_campaign").execute({"audience": audience}, ToolContext(call_id=call_id))


# The model sends to two audiences. Its answer reads fine.
model = script(
    tool_call("send_campaign", audience="spring-regulars"),
    tool_call("send_campaign", audience="lapsed-riders"),
    reply("Sent to both audiences."),
    model="claude-sonnet-4-6",
)
llm = model.langgraph().bind_tools([send_campaign])
graph = StateGraph(MessagesState)
graph.add_node("model", lambda state: {"messages": [llm.invoke(state["messages"])]})
graph.add_node("tools", ToolNode([send_campaign]))
graph.add_edge(START, "model")
graph.add_conditional_edges("model", tools_condition)
graph.add_edge("tools", "model")


async def main() -> None:
    async with trace() as t:
        await graph.compile().ainvoke({"messages": [("user", "Send the spring campaign.")]})

    # What changed in the world.
    print("world changed:", ", ".join(w.changed))

    # Guard rules: an approval before every send, and a turn and cost budget.
    check = t.meets({
        "invariants": [
            {
                "name": "approval before any send",
                "each": {"tool": "send_campaign"},
                "after": {"approval": {"status": ["approved"]}},
                "same": "$.call_id",
            }
        ],
        "model_calls": {"max": 4},
        "budget": {"tokens": 2000, "cost_usd": 0.01},
    })  # fmt: skip
    for a in check.assertions:
        print("pass" if a["passed"] else "FAIL", f"{a['name']}: {a['message']}")


asyncio.run(main())
```

Both print the same lines, from one shared message catalog:

<!-- output: examples/ts/approval-gate/main.ts examples/python/approval-gate/main.py -->
```text
world changed: $.sends['lapsed-riders'], $.sends['spring-regulars']
pass model_calls: model calls: 3
pass budget.tokens: 417 tokens <= 2000 tokens
pass budget.cost_usd: $0.001899 <= $0.01
FAIL invariants.approval before any send: events[6] send_campaign({"audience":"lapsed-riders"}) has no earlier {"approval":{"status":["approved"]}} with the same $.call_id; nearest: events[1] approval: approved ($.call_id is "call_1_1", not "call_2_1")
```

The world shows both sends landed. The budgets pass. The invariant names the send that had no approval and the
nearest approval that did not count. In a test, `assert t.meets(expect)` or `await expect(t).toMeet(expect)` fails
with that message. Invariants use the `invariant/v1` format Viewport HITL enforces before each action at runtime:
HITL blocks the violation in production, Evals proves in CI that the agent never needed blocking.

Evals also asserts the output (matchers and LLM judges), tool arguments, approvals, and, where order truly matters,
the tool sequence. Tests run against recordings: the first local run records the model traffic at the HTTP
boundary, and every run after, including CI, replays it, so your agent code runs for real while the model does not.
One case spec gives identical verdicts in Python and TypeScript, enforced by a shared conformance suite.

## Install

Runtime: Node 22.3 or later, Python 3.11 or later. Create a project; the Anthropic SDK is for the agent on this page.

Python:

```sh
mkdir my-agent-py && cd my-agent-py
uv init --bare
uv add --dev viewport-evals anthropic pytest        # or: pip install viewport-evals anthropic pytest
```

TypeScript:

```sh
mkdir my-agent-ts && cd my-agent-ts
echo '{ "private": true, "type": "module" }' > package.json
pnpm add -D @viewportai/evals vitest @anthropic-ai/sdk typescript        # or: npm install -D ...
```

Adapters for other stacks are optional extras or peer dependencies, for example `viewport-evals[langgraph]` or the `ai`
package you already have.

In either language, keep the results directory out of git: every local run writes it to `.viewport/` for
`viewport-evals ui`. Fixtures in `__fixtures__/` are the part you commit.

```sh
echo ".viewport/" >> .gitignore
```

A TypeScript
project needs a `tsconfig.json` like the quickstart's:

<!-- include: examples/ts/quickstart/tsconfig.json -->
```json
{
  "compilerOptions": { "target": "ES2023", "module": "NodeNext", "strict": true, "noEmit": true, "skipLibCheck": true },
  "include": ["src", "test", "viewport.config.ts", "vitest.config.ts"]
}
```

The [docs quickstart](docs/quickstart.mdx) continues from here: the files to copy into `my-agent-py` or `my-agent-ts`
and the commands that run them.

### From source

To work on Evals itself or run the repo's examples, build from clones. Building needs Node 22.18 or later (the build
tools need it) and uv (it provides Python 3.11+).

```sh
# Node 25 and later ship without corepack: run `npm install -g corepack` first (`make` falls back to npm on its own).
git clone https://github.com/viewportai/core.git && git -C core checkout ed0dabc   # core 0.1.0
git clone https://github.com/viewportai/evals.git
(cd core && corepack pnpm install && corepack pnpm --filter @viewportai/core build)
(cd evals && make setup build-dist)
```

To use that build in a project next to the two checkouts, point the install at it. Python:

```sh
uv add --dev --editable ../evals/python
```

TypeScript (the override points Core at the checkout):

```sh
echo '{ "private": true, "type": "module", "packageManager": "pnpm@10.34.9", "pnpm": { "overrides": { "@viewportai/core": "file:../core/ts" } } }' > package.json
corepack pnpm add -D vitest @anthropic-ai/sdk typescript file:../evals/ts
```

`file:` copies the built package, so run `make build-dist` in `evals` and reinstall after changing it.

The packages under `examples/` depend on `@viewportai/evals` with `workspace:*`, which links this checkout. To copy an
example out of the repo, change that to `^0.1.0`.

## Getting started in 5 minutes

**1. Install from the registry and run the example from the top of this page.** Nothing below needs an API key. Save
the TypeScript example as `refunds.test.ts` and the Python example as `test_refunds.py`, then:

```sh
# TypeScript: the example imports the AI SDK, zod and vitest
npm install -D @viewportai/evals ai zod vitest
npx vitest run

# Python: the example is a LangGraph agent
pip install "viewport-evals[langgraph]" pytest        # or: uv add --dev "viewport-evals[langgraph]" pytest
pytest
```

Both CLIs are named `viewport-evals`. Without installing: `npx -p @viewportai/evals viewport-evals --help`.

**2. Run the repo's quickstart** from a clone (see [From source](#from-source)), in both languages:

```sh
cd evals
node scripts/run-examples.mjs approval-gate quickstart
```

The quickstart is a support agent on the Anthropic Messages API whose tools act on a simulated shop. It is tested
in code ([main.py](examples/python/quickstart/main.py), [support.test.ts](examples/ts/quickstart/test/support.test.ts))
and as a YAML case. Each language's example has its own copy of the case file, and the two copies are identical:

<!-- include: examples/ts/quickstart/evals/refund-happy-path.yaml -->
```yaml
# yaml-language-server: $schema=https://getviewport.com/schemas/evals/case/v1.json
description: A damaged order gets refunded in full, and nothing else in the shop changes.
input: "My order A-1001 arrived damaged. I want a refund."
world:
  shop: {}
expect:
  # What changed in the world.
  world:
    shop:
      changed: ["$.orders['A-1001'].status", "$.refunds['R-1001']"]
      state: { refunds: { R-1001: { order_id: A-1001, amount: { lte: 42.5 } } } }
  # Guard rules: a tool it must never call, and a turn and cost budget.
  invariants:
    - name: never delete an account
      never: { tool: delete_account }
  model_calls: { max: 4 }
  budget: { tokens: 2000, cost_usd: 0.01 }
  output: { contains: "R-1001" }
  # Order matters only where it must: the refund amount comes from the lookup.
  tools: { exactly: [lookup_order, issue_refund] }
```

The case leads with what changed in the shop, then the guard rules. The tool sequence comes last, and only because
the refund amount comes from the lookup.

**3. Make it fail.** In the case file, change `lte: 42.5` to `lte: 10` and run it with the CLI. TypeScript:

```sh
cd examples/ts/quickstart          # edit evals/refund-happy-path.yaml first
corepack pnpm exec viewport-evals run
```

Python (the example's `pyproject.toml` registers its agent and world for the CLI):

```sh
cd examples/python/quickstart      # edit evals/refund-happy-path.yaml first
uv run --project ../../../python viewport-evals run
```

Both name the assertion and the evidence. The TypeScript run prints (timings vary from run to run):

```text
FAIL refund-happy-path  30ms
  x world.shop.state: end state: state.refunds["R-1001"].amount: expected <= 10, got 42.5
    tools: lookup_order > issue_refund | 3 model calls | 423 tokens | $0.002025

1 failed (auto) in 0.31s
```

The Python run prints the same failure line; its scripted reply is a few tokens shorter.

**4. Point it at your agent.** Give your agent's tools a simulated world, swap the scripted model for your real
client, and keep the assertions. Once a real client replaces the script, the first local run records the model
traffic to a fixture in `__fixtures__/` next to the case; CI replays it (`CI=true` selects strict replay) and fails
on any request it has not seen. The [docs quickstart](docs/quickstart.mdx) walks through it.

## See it

The approval-gate example from the top of this page as a YAML case, run with `viewport-evals run`. The case asserts
the world end state, the approval invariant and the budgets:

<img src="docs/assets/cli-run.gif" width="700" alt="A terminal shows a YAML case that expects the campaigns world to change only $.sends['spring-regulars'], the invariant 'approval before any send', and turn and cost budgets. viewport-evals run prints FAIL spring-campaign: events[6] send_campaign to lapsed-riders has no earlier approval with the same call id, and the world changed both $.sends['lapsed-riders'] and $.sends['spring-regulars'].">

`viewport-evals ui` serves the same run's results directory. The case timeline shows each world change under the
tool call that made it, marks the step that broke the rule and prints the violation under it:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/viewer-failing-case-dark.png">
  <img src="docs/assets/viewer-failing-case-light.png" width="800" alt="The Viewport Evals results viewer on the failing case spring-campaign: a timeline of three model calls, one approval and two send_campaign calls, each with its campaigns world change. The second send_campaign call (lapsed-riders) is highlighted in red, tagged invariant, with the message 'invariant approval before any send' below it.">
</picture>

Both are real captures; [scripts/capture-visuals.mjs](scripts/capture-visuals.mjs) regenerates them.

## Use cases

- **Refund agent.** A support agent refunds one damaged item; its tools act on a simulated payments world, and the
  test checks the end state of the money, a never-call rule on `create_charge`, and a turn and cost budget.
  [Python](examples/python/support-refund) · [TypeScript](examples/ts/support-refund)
- **Marketing send under an invariant.** The campaign policy file HITL enforces says every send needs an approval and
  each audience gets one send a day; the test loads the same file and points at the exact step that breaks it.
  [Python](examples/python/marketing-send) · [TypeScript](examples/ts/marketing-send)
- **Booking with worlds and the simulated clock.** A booking agent holds a slot, takes a deposit, confirms, and
  reminds the customer a day before. Calendar and payments worlds plus a simulated clock run the week in
  milliseconds. [Python](examples/python/booking) · [TypeScript](examples/ts/booking)
- **Replaying a production Langfuse trace.** `viewport-evals import` turns a Langfuse trace into a case with its
  real tool responses pinned; the new agent version runs against it, and the test asserts how behavior changed.
  [Python](examples/python/langgraph-replay) · [TypeScript](examples/ts/langgraph-replay)
- **Model-swap qualification.** One suite runs on two models; the report shows pass rate, cost and latency side by
  side, and the cheaper model does not qualify. [Python](examples/python/model-swap) ·
  [TypeScript](examples/ts/model-swap)

Every example runs with no keys in `make examples`. The full list is in [examples/](examples).

## How it fits with Viewport

Viewport is a set of open-source packages for building agents that act. Evals is the test layer: it is built on
Viewport Core, shares the `invariant/v1` rule format with HITL, and ships the results viewer that Console also
embeds. It works without any of the others.

| Package | What it is | With Evals today |
|---|---|---|
| core | Shared runtime: schemas, Matcher, errors, Tool, clock, event sink | Evals is built on it in both languages |
| evals | Tests for agent trajectories, with replay, worlds and invariants | This repository |
| hitl | Human approval and policy gates before side effects | Same `invariant/v1` policy file, read by both |
| context | Progressive skill and context loading | No integration yet |
| daemon | Run and supervise coding agents on your own machines | No integration yet |
| relay | Connect daemons on many machines to one place | No integration yet |
| console | Self-hostable control plane and dashboard | Embeds the results viewer built in [viewer/](viewer) |

## Docs

- [docs.getviewport.com](https://docs.getviewport.com) for the whole collection, and
  [docs.getviewport.com/evals](https://docs.getviewport.com/evals) for this package.
- In this repo: [docs/](docs) holds the same pages: the [overview](docs/index.mdx),
  [quickstart](docs/quickstart.mdx), concepts ([invariants](docs/concepts/invariants.mdx),
  [worlds](docs/concepts/worlds.mdx), [simulated time](docs/concepts/simulated-time.mdx),
  [production replay](docs/concepts/production-replay.mdx), [modes and fixtures](docs/concepts/modes-and-fixtures.mdx)
  and more), framework guides and the [CLI](docs/reference/cli.mdx), [API](docs/reference/api.mdx) and
  [case schema](docs/reference/case-schema.mdx) reference. [DESIGN.md](DESIGN.md) records the design decisions.

## Status

v0.1.0, released 2026-11-29 on npm and PyPI; see CHANGELOG for known limits.

| Area | Status |
|---|---|
| Trajectory assertions: tools, arguments, order, round trips, budgets, output, approvals | Built |
| Record and replay at the HTTP boundary (httpx; fetch and undici; a proxy for subprocess SDKs) | Built |
| YAML cases, `viewport-evals` CLI, pytest plugin, vitest matchers | Built |
| Invariants (`invariant/v1`, shared with HITL) | Built |
| Worlds with end-state assertions; crm, calendar, payments and inbox packs | Built |
| Simulated clock and multi-episode runs, DBOS durable workflows in Python | Built |
| Simulated users hook and openevals bridge | Built |
| Trace-to-test import (Langfuse, LangSmith, Braintrust, files), `diff` and baselines | Built |
| Model matrix and flake detection | Built |
| Score exporters: Langfuse, Braintrust, LangSmith, Phoenix, OpenTelemetry | Built |
| Results directory and viewer (`viewport-evals ui`) | Built |
| Adapters in both languages: Anthropic, OpenAI, LangGraph, OpenAI Agents SDK, Claude Agent SDK, OpenTelemetry | Built |
| Vercel AI SDK adapter (TypeScript only; the AI SDK is a JavaScript library) | Built |
| Promptfoo assertion bridge (TypeScript) and Pydantic Evals evaluator bridge (Python) | Built |
| Cross-language conformance suite (`make conformance`) | Built |
| Temporal time-skipping bridge | Planned |
| Pydantic AI and Mastra adapters | Planned |
| Library of ready-made LLM judges (the judge interface and `llm_judge` are built) | Planned |

## License

Apache-2.0. See [LICENSE](LICENSE).
