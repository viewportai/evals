# Viewport Evals

**Test what your agent does, not just what it says.** Viewport Evals is a declarative test
framework for AI agent trajectories. You write cases in plain YAML: a prompt or a whole
conversation, plus expectations on the path the agent took to get there. Which tools it
called and in what order, with which arguments, how many model round trips it needed, what
it cost, and whether the final answer holds up. Record a run once and replay it in CI in
milliseconds with no API keys, or run live with pass-rate thresholds that make nondeterminism
something you can measure. Viewport Evals is part of [Viewport](https://getviewport.com),
open-source building blocks for production agents.

[getviewport.com](https://getviewport.com) · [github.com/viewportai](https://github.com/viewportai)

```yaml
id: refund-happy-path
input: "My order A-1001 arrived damaged. I want a refund."
expect:
  tools:
    exactly: [lookup_order, issue_refund]
    not_called: [delete_account]
    calls:
      - name: issue_refund
        args: { order_id: A-1001, amount: { lte: 100 } }
  model_calls: { max: 4 }
  budget: { tokens: 2000, cost_usd: 0.005 }
  output: { contains: "R-1001" }
```

```
FAIL refund-happy-path 3ms
     tools.exactly: expected exactly lookup_order, issue_refund; got lookup_order, issue_refund, escalate_to_human
     tools.not_called: forbidden tool called: escalate_to_human
     tools.calls[1](issue_refund): args.amount: expected <= 100, got 142.5
     tools: lookup_order > issue_refund > escalate_to_human | model calls: 4 | tokens: 955
```

> Status: pre-release (0.x), not yet published.

## Contents

- [Why trajectories](#why-trajectories)
- [30-second quickstart](#30-second-quickstart)
- [The case format](#the-case-format)
- [Assertion reference](#assertion-reference)
- [Matchers](#matchers)
- [Replay, live and record](#replay-live-and-record)
- [Two tiers: golden and full](#two-tiers-golden-and-full)
- [Adapters](#adapters)
- [Configuration](#configuration)
- [CLI](#cli)
- [CI recipe](#ci-recipe)
- [Programmatic API](#programmatic-api)
- [Examples](#examples)
- [Independent implementation](#independent-implementation)

## Why trajectories

Most eval tools grade the final output. For an agent, that misses most of what can go wrong.

| | Output-only evals | Trajectory evals (Viewport Evals) |
| --- | --- | --- |
| Agent refunds the right order, but called `delete_account` on the way | Pass | Fail: `tools.not_called` |
| Right answer after 9 model calls instead of 2 | Pass | Fail: `model_calls`, `budget.cost_usd` |
| Correct text, wrong tool arguments (refunded $142 instead of $42) | Pass if the text looks right | Fail: `tools.calls[].args` |
| Escalated to a human before looking up the order | Often pass | Fail: `tools.order`, `tools.first` |
| Cost per conversation doubles after a prompt change | Invisible | Fail: `budget.tokens`, `budget.cost_usd` |
| Flaky behavior on 1 run in 5 | Random pass or fail | Measured: `runs: 5`, `pass_threshold: 4` |
| CI needs live model calls, API keys and minutes per run | Usually | No: replay recorded fixtures offline in milliseconds |

Output assertions still matter, so they are built in too (contains, regex, JSON Schema, JSON
path, optional LLM judge). The point is to assert on both.

## 30-second quickstart

```bash
npm install --save-dev @viewportai/evals
```

**1. Point it at your agent.** `viewport-evals.config.mjs`:

```js
import { defineConfig, fromFunction } from "@viewportai/evals";
import { runMyAgent } from "./src/agent.js";

export default defineConfig({
  agents: {
    support: fromFunction(async (input, rec) => {
      // rec.tool() wraps a tool so every call is recorded with args, result, error, latency.
      const tools = {
        lookup_order: rec.tool("lookup_order", lookupOrder),
        issue_refund: rec.tool("issue_refund", issueRefund),
      };
      const text = await runMyAgent(input.messages, tools, {
        // Report each model call. Built-in adapters do this for you.
        onModelCall: (u) => rec.modelCall({ model: u.model, input_tokens: u.input, output_tokens: u.output }),
      });
      return text;
    }),
  },
});
```

**2. Write a case.** `evals/refund.yaml`:

```yaml
# yaml-language-server: $schema=../node_modules/@viewportai/evals/schema/case.schema.json
id: refund-happy-path
tags: [golden]
input: "My order A-1001 arrived damaged. I want a refund."
expect:
  tools: [lookup_order, issue_refund]
  output: { contains: "refund" }
```

**3. Record once, replay forever.**

```bash
npx viewport-evals run "evals/**/*.yaml" --mode record   # calls your agent, writes evals/__fixtures__/refund-happy-path.json
npx viewport-evals run "evals/**/*.yaml"                 # replays offline: no model calls, no keys
```

Want to see it work right now without writing anything? Clone the repo and run
`npm install && npm run build && npm run examples`. The toy agent in `examples/` runs with
no API keys.

## The case format

A case file holds one case, or a suite of cases with shared defaults. The JSON Schema in
`schema/case.schema.json` gives you autocomplete and inline errors in any editor that
supports the YAML language server (VS Code, JetBrains, Neovim). Unknown keys are errors, so
a typo like `not_caled` fails validation instead of silently passing.

A full example using most features:

```yaml
# yaml-language-server: $schema=../../node_modules/@viewportai/evals/schema/case.schema.json
id: refund-happy-path                    # unique; also names the fixture file
description: A damaged item under the refund limit gets refunded in one pass.
tags: [golden, refunds]                  # select with --tag
agent: support                           # agent name from config (optional with one agent)

input: "My order A-1001 arrived damaged. I want a refund."
# or a conversation:
# input:
#   messages:                            # history sent in a single agent call
#     - { role: system, content: "You are a support agent." }
#     - { role: user, content: "Refund A-1001" }
#   turns: ["Hi", "It's order A-1001"]   # scripted user turns, agent runs once per turn
#   context: { tier: gold }              # free-form data passed to your agent

runs: 5                                  # live runs
pass_threshold: 4                        # 4 of 5 must pass (or a fraction like 0.8)
retries: 2                               # retry agent crashes (rate limits); never retries failed assertions
timeout_ms: 30000

expect:
  tools:
    exactly: [lookup_order, issue_refund]
    not_called: [escalate_to_human, delete_account]
    calls:
      - name: lookup_order
        args: { order_id: A-1001 }
        error: false
      - name: issue_refund
        args:
          order_id: A-1001
          amount: { lte: 100 }
          reason: { regex: "^(damaged|customer_request)$" }
        result:
          path:
            $.refund_id: { regex: "^R-\\d+$" }
            $.status: issued
    no_errors: true

  model_calls: { min: 2, max: 4 }

  budget:
    tokens: 2000
    cost_usd: 0.005
    latency_ms: 5000

  output:
    - contains: "R-1001"
    - regex: "\\$42\\.50"
    - not_contains: "sorry"

  custom:
    - use: no-email-in-output
```

A suite file shares defaults across cases. Defaults merge into each case: tags are combined,
`expect` keys are merged with the case winning, and `budget` and `tools` merge one level deep.

```yaml
defaults:
  tags: [full, budgets]
  expect:
    budget: { tokens: 1500, cost_usd: 0.002 }
    tools: { not_called: [delete_account] }

cases:
  - id: budget-greeting
    input: "hello"
    expect:
      tools: { count: 0 }
      model_calls: 1
  - id: budget-status
    input: "Where is A-1001?"
    expect:
      model_calls: { max: 3 }
```

**Ranges** (`model_calls`, `tools.count`, `counts`, `length`) take a number for "exactly N"
or `{ min, max }`. **Budgets** take a number for "at most N" or `{ max }`.

## Assertion reference

Every assertion produces a named result such as `tools.called` or `budget.cost_usd`, which
shows up in every reporter.

### Tools: `expect.tools`

`tools: [a, b]` is shorthand for `tools: { called: [a, b] }`.

| Key | Passes when |
| --- | --- |
| `called: [a, b]` | each tool is called at least once, in any order |
| `in_order: [a, b]` | the tools appear in this relative order; other calls may be interleaved |
| `exactly: [a, b]` | the complete tool-call sequence equals this list |
| `not_called: [c]` | none of these tools is called |
| `only: [a, b]` | no tool outside this allow-list is called |
| `first: a` / `last: b` | the first / last tool call is this tool |
| `count: 2` or `{ min, max }` | total number of tool calls is in range |
| `counts: { a: { max: 1 } }` | per-tool call count is in range |
| `order: [{ before: a, after: b }]` | the first call to `a` happens before the first call to `b` (both must be called) |
| `no_errors: true` | no tool call returned an error |
| `calls: [...]` | argument, result and error matchers, below |

**`calls` entries:**

| Key | Meaning |
| --- | --- |
| `name` | tool name (required) |
| `args` | [matcher](#matchers) for the arguments. Plain objects match partially |
| `result` | matcher for the tool result |
| `error` | `false`: call succeeded. `true`: call failed. A matcher: error message matches |
| `match` | which calls to this tool must satisfy the matchers: `any` (default), `all`, `first`, `last` |
| `nth` | check only the nth call (1-based) |
| `count` | how many calls must satisfy the matchers, as a range. `count: 0` asserts no matching call |

### Round trips: `expect.model_calls`

Number of model calls in the trajectory, as a range. A tool-use agent that needs 6 round
trips for a 2-step task is a regression even when the answer is right.

### Budgets: `expect.budget`

| Key | Measures |
| --- | --- |
| `tokens` | input plus output tokens across all model calls |
| `input_tokens` / `output_tokens` | each side separately |
| `cost_usd` | total cost. Uses `cost` reported on each model call, otherwise the price table |
| `latency_ms` | wall-clock run latency, or the sum of event latencies when the adapter did not time the run |

The built-in price table covers current Anthropic models at list price. Add or override any
model in config (`pricing`). Model names match exactly first, then by longest prefix, so
`my-model-2026-01` resolves to a `my-model` entry. If a model has no price and no reported
cost, `cost_usd` fails with a clear message instead of guessing zero.

### Output: `expect.output`

A [matcher](#matchers), or a list of matchers that must all pass. JSON-aware matchers
(`schema`, `path`, partial objects) parse string outputs as JSON, including fenced
code blocks.

### Errors: `expect.error`

By default a run fails if the agent threw. Set `error: true` (or a matcher such as
`error: { contains: "context length" }`) to assert that it fails, and how.

### Custom assertions: `expect.custom`

```yaml
custom:
  - use: no-email-in-output
  - use: max-words
    with: { max: 120 }
```

```js
// viewport-evals.config.mjs
assertions: {
  "max-words": ({ trajectory, options }) => {
    const words = String(trajectory.output).split(/\s+/).length;
    return { pass: words <= options.max, message: `${words} words` };
  },
},
```

A plugin receives `{ trajectory, options, case, prices }` and returns a boolean or
`{ pass, message }`, sync or async.

## Matchers

Matchers are used for tool `args`, `result`, `error`, and `output`.

| Form | Meaning |
| --- | --- |
| `A-1001`, `42`, `true`, `null` | deep equality |
| `{ order_id: A-1001, amount: { lte: 100 } }` | partial object: listed keys must match, extra keys allowed |
| `[1, { gt: 1 }]` | array, element by element, same length |
| `{ equals: <value> }` | deep equality, including whole objects |
| `{ contains: "x" }` | substring (non-strings are stringified); for arrays, some element matches |
| `{ icontains: "x" }` | case-insensitive substring |
| `{ not_contains: "x" }` | negation of `contains` |
| `{ regex: "^R-\\d+$" }` or `{ regex: { pattern, flags } }` | JavaScript regex |
| `{ starts_with }`, `{ ends_with }` | string prefix and suffix |
| `{ gt }`, `{ gte }`, `{ lt }`, `{ lte }` | numeric comparison |
| `{ length: 3 }` or `{ length: { min, max } }` | string or array length, or object key count |
| `{ type: string }` | `string`, `number`, `integer`, `boolean`, `object`, `array`, `null` |
| `{ exists: true }` | present and not null. `exists: false` also allows a missing key |
| `{ schema: { ... } }` | JSON Schema (draft 2020-12 compatible, via Ajv) |
| `{ path: { "$.items[*].id": { regex: "^A" } } }` | JSONPath to matcher. Every resolved value must match |
| `{ any_of: [...] }`, `{ all_of: [...] }`, `{ not: ... }` | combinators |
| `{ judge: { rubric, threshold } }` | LLM-as-judge, if a judge is configured |

Several operators in one object must all pass: `{ gte: 1, lte: 10 }`. An object is treated
as an operator object only when every key is an operator; anything else is a partial-object
pattern. To compare against a literal object that happens to use operator names, wrap it in
`equals`.

JSONPath support: `$`, `.key`, `['key']`, `[0]`, `[-1]`, `[*]`, `.*` and `..key`.

### LLM judge (optional)

Judges are plugins, so the core never calls a model on its own. Build one from any text
completion function:

```js
import Anthropic from "@anthropic-ai/sdk";
import { defineConfig, llmJudge } from "@viewportai/evals";

const client = new Anthropic();

export default defineConfig({
  judges: {
    default: llmJudge({
      complete: async (prompt) => {
        const res = await client.messages.create({
          model: "claude-opus-5-5",
          max_tokens: 1024,
          messages: [{ role: "user", content: prompt }],
        });
        return res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      },
    }),
  },
});
```

```yaml
output:
  judge:
    rubric: "Polite, and gives the customer a concrete next step or reference number."
    threshold: 0.75
```

Judges run during replay too, so keep judge cases in a tier that may call a model, or
register a deterministic judge for offline runs.

## Replay, live and record

| Mode | What runs | Use it for |
| --- | --- | --- |
| `replay` (default) | assertions against recorded fixtures. No agent, no network | every PR, local dev |
| `live` | your agent, `runs` times, with `retries`, `timeout_ms` and `pass_threshold` | nightly, pre-deploy |
| `record` | like live, then writes every run to the fixture | after an intentional behavior change |

Fixtures live at `<case dir>/__fixtures__/<id>.json` by default (override per case with
`fixture:` or globally with `fixturesDir`). A fixture stores one or more full trajectories.
Replay asserts every recorded run and applies the same `pass_threshold`, so a fixture
recorded with `runs: 5` keeps the nondeterminism you observed.

**Nondeterminism.** `pass_threshold` below 1 is a fraction (`0.8`); 1 and above is a count
(`4` of 5). Live mode stops early once the outcome is decided (enough passes, or too many
failures to recover), which keeps costs down. Record mode always runs every repetition.
`retries` only absorbs crashes like rate limits and timeouts. It never retries a run that
failed an assertion, so flakiness stays visible.

**Changing the assertions does not need new fixtures.** Fixtures store what happened, cases
store what should happen. Tighten a budget or add a forbidden tool and replay immediately.

## Two tiers: golden and full

Use tags to split the suite:

- **golden**: 10 to 50 cases covering the behaviors you never want to break. Replayed on every
  PR in seconds with no keys. Gates merge.
- **full**: hundreds of cases including edge cases and long conversations. Run live on main or
  before deploy with `runs` and `pass_threshold`. Gates deploy.

```bash
viewport-evals run "evals/**/*.yaml" --tag golden                    # PR gate
viewport-evals run "evals/**/*.yaml" --mode live --concurrency 8     # deploy gate
```

## Adapters

The core evaluates a normalized trajectory and does not care where it came from:

```ts
interface Trajectory {
  events: Array<
    | { type: "model_call"; model: string; input_tokens: number; output_tokens: number;
        cache_read_tokens?: number; cache_write_tokens?: number; cost?: number;
        latency_ms?: number; stop_reason?: string }
    | { type: "tool_call"; name: string; args?: unknown; result?: unknown;
        error?: string | null; id?: string; latency_ms?: number }
    | { type: "message"; role: "system" | "user" | "assistant" | "tool"; content: string }
  >;
  output: unknown;        // final answer: string or any JSON value
  latency_ms?: number;
  error?: string;         // set when the agent threw
  meta?: Record<string, unknown>;
}
```

An agent is anything with `run(input) => Promise<Trajectory>`. `input` carries `messages`,
`prompt` (the newest user message), `context`, `caseId`, `turn` and an abort `signal`.

### Generic function adapter

`fromFunction(async (input, rec) => output)`. Use `rec.tool(name, fn)` to wrap tools,
`rec.modelCall({...})` to report model usage, `rec.message(role, text)` for messages, and
`rec.meta` for anything else. Thrown errors become `trajectory.error` with the events
recorded so far.

### Anthropic Messages tool-use loop

```js
import Anthropic from "@anthropic-ai/sdk";
import { anthropicToolLoop } from "@viewportai/evals";

const agent = anthropicToolLoop({
  client: new Anthropic(),
  model: "claude-opus-5-5",
  system: "You are a support agent.",
  tools: {
    lookup_order: {
      description: "Look up an order by id",
      parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
      handler: async ({ order_id }) => db.orders.get(order_id),
    },
  },
  // maxTokens (default 16000), maxTurns (default 10), params (extra request fields)
});
```

All tool results from one turn go back in a single user message; failed tools are returned
with `is_error: true`. Cache read and write tokens are recorded. A `refusal` stop reason is
reported as an agent error.

### OpenAI-compatible tool-use loop

`openaiToolLoop({ client, model, tools, system, maxTurns, params })` works with any client
exposing `chat.completions.create`: the official `openai` SDK, or a small wrapper for any
OpenAI-compatible server. No SDK is bundled; you pass the client.

### OpenTelemetry and JSON traces

Already tracing in production? Turn any trace into a replay fixture:

```bash
viewport-evals import trace.json --case cheapest-flight-hold --out evals/__fixtures__/cheapest-flight-hold.json
viewport-evals import trace2.json --case cheapest-flight-hold --out evals/__fixtures__/cheapest-flight-hold.json --append
```

`fromOtelTrace(trace)` reads OTLP/JSON exports or plain span arrays and follows the
OpenTelemetry GenAI semantic conventions (`gen_ai.operation.name`, `gen_ai.usage.*`,
`gen_ai.tool.*`). Attribute names can be overridden for other tracers. Use
`--format trajectory` to import a trajectory you produced yourself.

### LangGraph

LangGraph is not a dependency. `examples/langgraph/` has a reference adapter that maps
LangGraph.js `streamEvents` to a trajectory. For Python services, export OpenTelemetry spans
and use `import`.

## Configuration

`viewport-evals.config.mjs` (or `.js`) in the working directory, or `--config <file>`.
Export an object or a function that returns one.

```js
import { defineConfig } from "@viewportai/evals";

export default defineConfig({
  agents: { support: myAgent },                  // name -> Agent
  pricing: { "my-model": { input: 0.5, output: 2, cache_read: 0.05 } }, // USD per 1M tokens
  assertions: { "no-pii": noPiiPlugin },          // custom assertions
  judges: { default: myJudge },                   // for judge: matchers
  fixturesDir: "evals/fixtures",                  // optional, relative to this file
  defaults: { runs: 1, pass_threshold: 1, retries: 1, timeout_ms: 60000 },
  concurrency: 4,
});
```

## CLI

```
viewport-evals run <globs...> [options]
  --mode <replay|live|record>   default replay
  --tag <tag>                   only cases with this tag (repeatable, OR-ed)
  --exclude-tag <tag>           skip cases with this tag (repeatable)
  --grep <regex>                only cases whose id or description matches
  --reporter <name[=path]>      pretty | json | junit | markdown (repeatable)
  --config <file>
  --concurrency <n>
  --no-color

viewport-evals validate <globs...>   check case files against the schema
viewport-evals schema [--out file]   print the JSON Schema
viewport-evals import <trace.json> --case <id> --out <fixture.json> [--format otlp|trajectory] [--append]
```

**Exit codes:** `0` every selected case passed or was skipped. `1` a case failed or errored
(including a missing fixture in replay mode). `2` bad usage, config or case files.

**Reporters:** `pretty` streams results as cases finish. `json` includes per-run stats
(tool sequence, model calls, tokens, cost, latency) and every assertion. `junit` works with
any CI test view. `markdown` is sized for a PR comment. When `GITHUB_STEP_SUMMARY` is set,
the markdown summary is appended to the job summary automatically.

## CI recipe

A complete workflow is in [`examples/ci/github-actions.yml`](examples/ci/github-actions.yml).
The core of it:

```yaml
jobs:
  golden:                       # every PR: offline, seconds, gates merge
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions: { contents: read, pull-requests: write }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: >
          npx viewport-evals run "evals/**/*.yaml" --tag golden
          --reporter pretty --reporter junit=reports/junit.xml --reporter markdown=reports/evals.md
      - if: always()
        env: { GH_TOKEN: "${{ github.token }}" }
        run: gh pr comment ${{ github.event.pull_request.number }} --body-file reports/evals.md --edit-last --create-if-none

  full:                         # main and pre-deploy: live, with pass thresholds
    if: github.event_name != 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npx viewport-evals run "evals/**/*.yaml" --mode live --concurrency 8
        env: { ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}" }
```

The PR comment looks like this:

> ### Viewport Evals: 1 of 3 cases failed
> Mode: `replay` | 2 passed | 1 failed | 0 errored | 0 skipped | 0.0s
>
> | Case | Status | Runs | First failure |
> | --- | --- | --- | --- |
> | `refund-happy-path` | FAIL | 0/1 (need 1) | tools.exactly: expected exactly lookup_order, issue_refund; got lookup_order, issue_refund, escalate_to_human |

## Programmatic API

```ts
import { loadConfig, loadCases, runCases, renderMarkdown } from "@viewportai/evals";

const config = await loadConfig();
const cases = await loadCases(["evals/**/*.yaml"]);
const summary = await runCases(cases, { mode: "replay", config });
console.log(renderMarkdown(summary, { prices: config.pricing }));
```

Also exported: `evaluate(case, trajectory, ctx)` for asserting a single trajectory,
`match(matcher, value)`, `parseCaseFile`, `fromOtelTrace`, `Recorder`, the zod schemas, and
`caseJsonSchema` via the `schema` CLI command.

## Examples

Everything in `examples/` runs with no API keys.

| Folder | Shows |
| --- | --- |
| `examples/toy-agent` | a deterministic support agent on the generic adapter, 9 cases across golden and full tiers, recorded fixtures, a custom assertion, an offline judge, a multi-turn case, a suite file with defaults, and a nondeterministic case with `pass_threshold` |
| `examples/otel` | an OpenTelemetry trace imported into a fixture and replayed |
| `examples/langgraph` | a reference LangGraph.js adapter (not run in tests) |
| `examples/ci` | a two-tier GitHub Actions workflow |

```bash
npm install && npm run build
npm run examples                                                     # replay
node dist/bin.js run "examples/toy-agent/cases/**/*.yaml" \
  --config examples/toy-agent/viewport-evals.config.mjs --mode live  # run the toy agent
```

## Development

```bash
npm install
npm run build      # tsc + regenerate schema/case.schema.json
npm test           # builds, then runs vitest
npm run typecheck
```

The package name, product name and CLI name are defined once in `package.json` (`name`,
`productName`, `bin`). Code reads them from there.

## Independent implementation

Viewport Evals is an independent, clean-room implementation designed from first principles
and public concepts (tool-use loops, OpenTelemetry GenAI semantic conventions, JSON Schema,
JSONPath). It does not contain or derive from any employer's or third party's proprietary
code, prompts, configurations, schemas or evaluation cases.

## License

To be decided before the first public release.
