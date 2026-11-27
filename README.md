# Viewport Evals

[![ci](https://github.com/viewportai/evals/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/viewportai/evals/actions/workflows/ci.yml)

Tests for agents that act: assert what your agent did, step by step, offline in pytest and vitest, for teams shipping
agents in Python or TypeScript.

## What it does

An agent asks a human to approve a campaign send for one audience, then sends it to two. Its final answer,
"Sent to both audiences.", reads fine, and a test on the output passes. Viewport Evals checks a rule over every step
of the run and names the exact step that broke it. Here the agent is a Vercel AI SDK loop in TypeScript and a
LangGraph graph in Python; the model is a script, so both run with no keys.

<!-- include: examples/ts/approval-gate/main.ts -->
```ts
import { trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

const audience = z.object({ audience: z.string() });
const tools = {
  request_approval: tool({
    description: "Ask a human to approve one send",
    inputSchema: audience,
    execute: async () => "approved",
  }),
  send_campaign: tool({
    description: "Send the campaign to one audience",
    inputSchema: audience,
    execute: async () => "sent",
  }),
};

// The model asks approval for one audience, then sends to two.
const model = script(
  toolCall("request_approval", { audience: "spring-regulars" }),
  toolCall("send_campaign", { audience: "spring-regulars" }),
  toolCall("send_campaign", { audience: "lapsed-riders" }),
  reply("Sent to both audiences."),
);

const approvalFirst = {
  name: "approval before any send",
  each: { tool: "send_campaign" },
  after: { tool: "request_approval", ok: true },
  same: "$.args.audience",
};

const t = await trace(() =>
  generateText({ model: model.aiSdk(), tools, prompt: "Send the spring campaign.", stopWhen: stepCountIs(10) }),
);
console.log(t.upholds(approvalFirst).message);
```

<!-- include: examples/python/approval-gate/main.py -->
```python
from langchain_core.tools import tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from viewportai.evals import trace
from viewportai.evals.testing import reply, script, tool_call


@tool
def request_approval(audience: str) -> str:
    """Ask a human to approve one send."""
    return "approved"


@tool
def send_campaign(audience: str) -> str:
    """Send the campaign to one audience."""
    return "sent"


# The model asks approval for one audience, then sends to two.
model = script(
    tool_call("request_approval", audience="spring-regulars"),
    tool_call("send_campaign", audience="spring-regulars"),
    tool_call("send_campaign", audience="lapsed-riders"),
    reply("Sent to both audiences."),
)

approval_first = {
    "name": "approval before any send",
    "each": {"tool": "send_campaign"},
    "after": {"tool": "request_approval", "ok": True},
    "same": "$.args.audience",
}

tools = [request_approval, send_campaign]
llm = model.langgraph().bind_tools(tools)
graph = StateGraph(MessagesState)
graph.add_node("model", lambda state: {"messages": [llm.invoke(state["messages"])]})
graph.add_node("tools", ToolNode(tools))
graph.add_edge(START, "model")
graph.add_conditional_edges("model", tools_condition)
graph.add_edge("tools", "model")

with trace() as t:
    graph.compile().invoke({"messages": [("user", "Send the spring campaign.")]})
print(t.upholds(approval_first).message)
```

Both print the same line, from one shared message catalog:

<!-- output: examples/ts/approval-gate/main.ts examples/python/approval-gate/main.py -->
```text
invariants.approval before any send: events[5] send_campaign({"audience":"lapsed-riders"}) has no earlier {"ok":true,"tool":"request_approval"} with the same $.args.audience; nearest: events[1] request_approval({"audience":"spring-regulars"}) ($.args.audience is "spring-regulars", not "lapsed-riders")
```

In a test, `assert t.upholds(rule)` or `expect(t).toUphold(rule)` fails with that message. The rule is an
`invariant/v1` document, the same format Viewport HITL enforces before each action at runtime: HITL blocks the
violation in production, Evals proves in CI that the agent never needed blocking.

Invariants are one part. Evals also asserts the tool sequence and arguments (`tools`), model round trips, token,
cost and latency budgets, the output (matchers and LLM judges), approvals, and what changed in simulated systems
(`world`). Tests run against recordings: the first local run records the model traffic at the HTTP boundary, and every
run after, including CI, replays it, so your agent code runs for real while the model does not. One case spec gives
identical verdicts in Python and TypeScript, enforced by a shared conformance suite.

## Install

Not yet on npm or PyPI; the first release lands December 11, 2026. Until then, install from source:

```sh
# Needs Node 22+ with corepack, Python 3.11+ and uv. Core is the shared runtime, also unreleased.
git clone https://github.com/viewportai/core.git
git clone https://github.com/viewportai/evals.git
(cd core && corepack pnpm install && corepack pnpm --filter @viewportai/core build)
(cd evals && make setup build-dist)
```

Then add it to a project that sits next to the two checkouts:

```sh
uv add --dev --editable ../evals/python   # Python: import viewportai.evals; CLI: uv run viewport-evals
pnpm add -D link:../evals/ts              # TypeScript: @viewportai/evals; CLI: pnpm exec viewport-evals
```

Once published, these become `uv add --dev viewport-evals` and `pnpm add -D @viewportai/evals`.

## Getting started in 5 minutes

**1. Install from source** as above. Nothing below needs an API key.

**2. Run the example from the top of this page and the quickstart**, in both languages:

```sh
cd evals
node scripts/run-examples.mjs approval-gate quickstart
```

The quickstart is a support agent on the Anthropic Messages API, tested in code
([main.py](examples/python/quickstart/main.py), [support.test.ts](examples/ts/quickstart/test/support.test.ts)) and
as a YAML case that both languages read:

<!-- include: examples/ts/quickstart/evals/refund-happy-path.yaml -->
```yaml
# yaml-language-server: $schema=https://getviewport.com/schemas/evals/case/v1.json
description: A damaged order gets looked up and refunded, within budget.
input: "My order A-1001 arrived damaged. I want a refund."
expect:
  tools:
    exactly: [lookup_order, issue_refund]
    calls: [{ tool_name: issue_refund, args: { order_id: A-1001, amount: { lte: 100 } } }]
    not_called: [delete_account]
  budget: { tokens: 2000, cost_usd: 0.01 }
  output: { contains: "R-1001" }
```

**3. Make it fail.** In `examples/ts/quickstart/evals/refund-happy-path.yaml`, change `lte: 100` to `lte: 10` and run
the case with the CLI:

```sh
cd examples/ts/quickstart
corepack pnpm exec viewport-evals run
```

The failure names the assertion and the evidence (timings vary from run to run):

```text
FAIL refund-happy-path  12ms
  x tools.calls[0](issue_refund): args.amount: expected <= 10, got 42.5
    tools: lookup_order > issue_refund | 3 model calls | 423 tokens | $0.002025

1 failed (auto) in 0.01s
```

**4. Point it at your agent.** Swap the scripted model for your real client and keep the assertions. The first local
run records the model traffic to a fixture in `__fixtures__/` next to the case; CI replays it (`CI=true` selects
strict replay) and fails on any request it has not seen. The [docs quickstart](docs/quickstart.mdx) walks through it.

## Use cases

- **Refund agent.** A support agent refunds one damaged item; its tools act on a simulated payments world, and the
  test checks the tool sequence, a cost budget and the end state of the money.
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

## Background

Viewport started in early 2026. These packages are the v0.1 rebuild: a set of small, composable primitives for
building agents that act, distilled from patterns the author built while leading an agent platform. They are
designed to work alone or together.

## Status

v0.1, unreleased.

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
| Adapters: Anthropic, OpenAI, Vercel AI SDK, LangGraph, OpenAI Agents SDK, Claude Agent SDK, OpenTelemetry | Built |
| Cross-language conformance suite (`make conformance`) | Built |
| Temporal time-skipping bridge | Planned |
| Pydantic AI and Mastra adapters | Planned |
| Library of ready-made LLM judges (the judge interface and `llm_judge` are built) | Planned |

## License

Apache-2.0. See [LICENSE](LICENSE).
