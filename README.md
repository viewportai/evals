# Viewport Evals

**Tests for agents that act.** Record the model calls, fake the world, fast-forward the clock, and assert what the
agent did to it, offline in pytest and vitest, in front of every PR merge. Viewport Evals checks what your agent did,
not only what it said: which tools it called, in what order, with which arguments, how many model round trips it
took, what it cost, whether it asked for approval before acting, what it changed in the systems it touched, and
whether the final answer holds up. Write the test in code with `trace()` or as a YAML case. The first
local run records the model calls; every run after, and every CI run, replays them, so your agent code runs for real
while the model does not. Tests run offline in pytest and vitest, with no API keys, in front of every PR merge. It
works alongside observability platforms such as Langfuse, Braintrust, LangSmith and Phoenix: they show you
production, Evals gates the change. One case spec gives identical verdicts in Python and TypeScript, proven by a
shared conformance suite. Part of [Viewport](https://getviewport.com), open-source packages for agents you can trust.

> **Status: In development.** Version 0.1.0 is built and tested in this repository but not yet published to npm or
> PyPI.

## 30-second quickstart

The model below is a `script(...)` fake from the testing helpers, so these run as-is with no keys. In your project,
pass your real client: the first local run records its traffic, CI replays it.

### Python (pytest)

```sh
uv add --dev viewport-evals anthropic
```

```python
# test_support.py
import json

from viewportai.evals import lte, trace
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call

TOOLS = [
    {"name": "lookup_order", "description": "Look up an order", "input_schema": {"type": "object"}},
    {"name": "issue_refund", "description": "Refund an order", "input_schema": {"type": "object"}},
]
RESULTS = {"lookup_order": {"status": "delivered", "total": 42.5}, "issue_refund": {"refund_id": "R-1001"}}


def support_agent(client, prompt: str) -> str:
    """A tool-use loop on the Messages API. `wrap` makes every model call and tool call visible."""
    client, messages = wrap(client), [{"role": "user", "content": prompt}]
    while True:
        msg = client.messages.create(model="claude-sonnet-4-6", max_tokens=1024, messages=messages, tools=TOOLS)
        messages.append({"role": "assistant", "content": msg.content})
        uses = [b for b in msg.content if b.type == "tool_use"]
        if not uses:
            return msg.content[0].text
        messages.append({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": u.id, "content": json.dumps(RESULTS[u.name])} for u in uses
        ]})


def test_refunds_a_damaged_order() -> None:
    model = script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 for $42.50 is on its way."),
        model="claude-sonnet-4-6",
    )
    with trace() as t:
        answer = support_agent(model.anthropic(), "My order A-1001 arrived damaged.")

    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
    assert not t.called("delete_account")
    assert len(t.model_calls) == 3
    assert t.usage.cost_usd < 0.01
    assert "R-1001" in answer
```

```sh
pytest     # the plugin loads automatically; async tests need no extra plugin
```

### TypeScript (vitest)

```sh
pnpm add -D @viewportai/evals vitest ai zod
```

```ts
// support.test.ts
import { lte, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, type LanguageModel, stepCountIs, tool } from "ai";
import { expect, test } from "vitest";
import { z } from "zod";

const tools = {
  lookup_order: tool({
    inputSchema: z.object({ order_id: z.string() }),
    execute: async () => ({ status: "delivered", total: 42.5 }),
  }),
  issue_refund: tool({
    inputSchema: z.object({ order_id: z.string(), amount: z.number() }),
    execute: async () => ({ refund_id: "R-1001" }),
  }),
};

const supportAgent = async (model: LanguageModel, prompt: string) =>
  (await generateText({ model, tools, prompt, stopWhen: stepCountIs(5) })).text;

test("refunds a damaged order", async () => {
  const model = script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 for $42.50 is on its way."),
    { model: "claude-sonnet-4-6" },
  );

  const t = await trace(() => supportAgent(model.aiSdk(), "My order A-1001 arrived damaged."));

  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t).toHaveModelCalls(3);
  expect(t).toBeWithinBudget({ tokens: 2000, cost_usd: 0.01 });
  expect(t.output).toContain("R-1001");
});
```

```ts
// vitest.config.ts: registers toHaveCalledTool, toHaveModelCalls, toBeWithinBudget and the other matchers
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { setupFiles: ["@viewportai/evals/vitest"] } });
```

### The same expectations as a YAML case

Register your agent once (`[tool.viewport.evals] agent = "app:support_agent"` in `pyproject.toml`, or
`defineConfig({ evals: { agent } })` in `viewport.config.ts`) and write cases in `evals/`:

```yaml
# evals/refund-happy-path.yaml (the id defaults to the file name)
input: "My order A-1001 arrived damaged. I want a refund."
expect:
  tools:
    exactly: [lookup_order, issue_refund]
    not_called: [delete_account]
    calls: [{ tool_name: issue_refund, args: { order_id: A-1001, amount: { lte: 100 } } }]
  model_calls: { max: 4 }
  budget: { tokens: 2000, cost_usd: 0.01 }
  output: { contains: "R-1001" }
```

```sh
uv run viewport-evals run      # or: pytest (YAML cases are collected as tests; tags become markers)
pnpm exec viewport-evals run   # or: describeCases("evals/**/*.yaml") in a vitest file; one-off: npx @viewportai/evals run
```

A failure names the assertion and the evidence. Tightening the case above to `exactly: [lookup_order]` and
`amount: { lte: 10 }`, then rescoring the quickstart example's recording, prints:

```
FAIL refund-happy-path  5ms
  x tools.exactly: expected exactly lookup_order; got lookup_order > issue_refund
  x tools.calls[0](issue_refund): args.amount: expected <= 10, got 42.5
    tools: lookup_order > issue_refund | 3 model calls | 423 tokens | $0.002025

1 failed (rescore) in 0.01s
```

Both CLIs print the same text; the messages come from one shared catalog.

## Modes

The mode decides whether your agent runs and where model responses come from. Set it with `--mode` (CLI),
`--viewport-mode` (pytest) or `VIEWPORT_EVALS_MODE`.

| Mode | Agent code | Model responses | Use it for |
|---|---|---|---|
| `auto` | runs | replayed when recorded, recorded when missing | local default |
| `replay` | runs | only from the fixture; a missing fixture or an unmatched request is an error | CI (the default when `CI` is set) |
| `record` | runs | real calls; the fixture is rewritten | after an intentional behavior change (`--rerecord`) |
| `rescore` | does not run | none: stored trajectories are evaluated again | new expectations on old runs, imported traces |
| `live` | runs | real calls; nothing is written | nightly or pre-deploy gates with `runs` and `pass_threshold` |

Replay works at the HTTP boundary (httpx in Python, `fetch` and undici in Node, a local proxy for the Claude Agent
SDK's child process), so it covers any stack that calls a model provider in-process. Auth headers are never stored.
See [modes and fixtures](docs/concepts/modes-and-fixtures.mdx).

## What you can assert

`tools` (called, not_called, in_order, exactly, unordered, only, first, last, counts, per-call `args` and `result`
matchers, `no_errors`, glob names such as `mcp__crm__*`), `model_calls`, `budget` (tokens, input and output tokens,
cost in USD, latency), `output`, `error`, `approvals` and `gated` actions, `skills`, `agents` with expectations
`within` one agent, `handoffs`, any `events`, and your own assertion plugins under `use`. Matchers include `lte`,
`regex`, `contains`, `jsonpath`, `json_schema`, `len`, `any_of`, `not` and `judge` for LLM-graded output. Repeated
runs pass on a threshold (`runs: 5`, `pass_threshold: 0.8`). Every key is in the
[case schema reference](docs/reference/case-schema.mdx).

Beyond single runs:

- **Invariants** (`expect.invariants`): rules over the whole run, such as "approval before any send" or "one charge
  per booking", in the same `invariant/v1` file Viewport HITL enforces at runtime. [Docs](docs/concepts/invariants.mdx)
- **Worlds** (`world:`, `expect.world`): simulated systems your agent's tools act on, with end-state assertions, and
  crm, calendar, payments and inbox packs. [Docs](docs/concepts/worlds.mdx)
- **Simulated time** (`simulated_clock`, `clock:`, multi-episode `input.script`): a week of reminders and webhooks in
  milliseconds, including DBOS durable workflows in Python. [Docs](docs/concepts/simulated-time.mdx)
- **Simulated users**: a turn producer writes each next user message from the conversation; an openevals bridge
  for LLM personas. [Docs](docs/concepts/simulated-users.mdx)
- **Trace-to-test**: `viewport-evals import langfuse:<id>` (also LangSmith, Braintrust and files) turns a production
  trace into a case, `replay: { tools: recorded }` serves its tool responses, and `expect.baseline` and
  `viewport-evals diff` assert the behavior change. [Docs](docs/concepts/production-replay.mdx)
- **Model matrix and flakes**: `run --model a,b` qualifies a cheaper model side by side, with `expect.when` per
  model; `run --repeat N` separates flaky failures from regressions. [Docs](docs/concepts/model-matrix.mdx)
- **Score exporters** to Langfuse, Braintrust, LangSmith, Phoenix and OpenTelemetry (`--reporter langfuse`), and a
  results directory served by `viewport-evals ui`. [Docs](docs/guides/exporters.mdx)

## Adapters

Capture comes from the framework when there is one, otherwise from a client wrapper or OpenTelemetry spans. "Auto"
adapters install themselves on the first `trace()`; the others take one line.

| Stack | TypeScript | Python |
|---|---|---|
| Anthropic SDK (`wrap(client)`) | built and tested | built and tested |
| OpenAI SDK, Chat Completions and Responses (`wrap(client)`) | built and tested | built and tested |
| Vercel AI SDK v7 (auto) | built and tested | not applicable |
| LangGraph (auto) | built and tested | built and tested |
| OpenAI Agents SDK (auto) | built and tested | built and tested |
| Claude Agent SDK (`query` from the adapter) | built and tested | built and tested |
| OpenTelemetry spans and OTLP import | built and tested | built and tested |
| Pydantic AI | not applicable | deferred past 0.1 |
| Mastra | deferred past 0.1 | not applicable |

Scripted model fakes (`script(...)`) ship for the same stacks, so tests of your own agent need no keys. See the
[guides](docs/guides/langgraph.mdx).

## Not in 0.1

- The interactive results viewer app (`viewport-evals ui` serves the results directory and a run list today).
- A Temporal time-skipping bridge (DBOS is supported in Python).
- Pydantic AI and Mastra adapters.

## Documentation

- [Overview](docs/index.mdx) and [quickstart](docs/quickstart.mdx)
- Concepts: [trajectories and traces](docs/concepts/trajectories-and-traces.mdx),
  [cases and expectations](docs/concepts/cases-and-expectations.mdx),
  [modes and fixtures](docs/concepts/modes-and-fixtures.mdx), [matchers](docs/concepts/matchers.mdx),
  [judges and plugins](docs/concepts/judges-and-plugins.mdx), [invariants](docs/concepts/invariants.mdx),
  [worlds](docs/concepts/worlds.mdx), [simulated time](docs/concepts/simulated-time.mdx),
  [simulated users](docs/concepts/simulated-users.mdx), [production replay](docs/concepts/production-replay.mdx),
  [model matrix and flakes](docs/concepts/model-matrix.mdx),
  [results and the viewer](docs/concepts/results-and-viewer.mdx), [conformance](docs/concepts/conformance.mdx)
- Guides: [LangGraph](docs/guides/langgraph.mdx), [OpenAI Agents SDK](docs/guides/openai-agents.mdx),
  [AI SDK](docs/guides/ai-sdk.mdx), [Claude Agent SDK](docs/guides/claude-agent-sdk.mdx), [DBOS](docs/guides/dbos.mdx),
  [Pydantic AI](docs/guides/pydantic-ai.mdx), [CI](docs/guides/ci.mdx), [score exporters](docs/guides/exporters.mdx)
- Reference: [CLI](docs/reference/cli.mdx), [API](docs/reference/api.mdx),
  [case schema](docs/reference/case-schema.mdx), [errors](docs/reference/errors.mdx),
  [reporters](docs/reference/reporters.mdx)
- Runnable, keyless examples: [examples/](examples)

## Development

```sh
make setup     # pnpm install, uv sync
make check     # lint, types, tests, conformance, build, examples, docs
```

Until `@viewportai/core` is published, it resolves to a sibling checkout at `../core`. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
