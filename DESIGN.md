# Viewport Evals: design (v0.1, milestone M1)

Status: draft, revised after api-designer review (section 18). Binding inputs: `../CLAUDE.md`,
`../FOUNDATIONS.md` v2. Evals depends on `@viewportai/core` / `viewport-core` for the trajectory types, Matcher engine,
Range and Budget evaluation, errors, YAML loader, ids, clock, `Tool` / `ToolMiddleware`, and the ambient sink plus
`trace()` scope. Evals deletes its own copies of all of those. Core's repo did not exist when this was written;
section 17 lists what Evals needs from it and the FOUNDATIONS changes this design proposes.

---

## 0. Positioning (owner decision, 2026-11-25)

**Viewport Evals is a complete agent eval framework**: trajectory assertions (tools, args, order, round trips),
output checks including LLM judges, token/cost/latency budgets, record/replay at the HTTP boundary, pass-rate
thresholds, CI gates, framework adapters, score export, and an open, self-hostable results viewer, with identical
semantics in Python and TypeScript proven by conformance vectors.

Tagline: **tests for agents that act.** Record the model calls, fake the world, fast-forward the clock, and assert
what the agent did to it, offline, in pytest and vitest, in front of every PR merge. It sits alongside observability
platforms (Langfuse, Braintrust, LangSmith, Phoenix): traces come in, scores go out.

What makes it stand out is that it tests **agents that take real actions** (section 20; build order 20.0):

1. **Simulated worlds**: stateful fakes (customers, calendar, payments, inbox) whose tools act on state, with
   end-state assertions on what changed. Reusable fake packs.
2. **Invariants: rules over time** (`expect.invariants`): "approval before any send", "at most one charge per booking", "never
   message without a grant", checked over the whole run, with failures that point at the offending step. The same
   rule language as HITL policies, so a rule is enforced at runtime (HITL) and asserted in tests (Evals).
3. **Production replay**: import traces from Langfuse, LangSmith or OTel, stub every tool with what actually
   happened, re-run a new agent version, and diff the behavior.
4. **Simulated time**: fast-forward reminders, waits, scheduled jobs and approval timeouts in long-horizon and
   durable (DBOS-style, LangGraph-style) runs.
5. **Simulated users**: a turn-producer hook for multi-turn conversations, with bridges to existing simulators
   (Scenario, openevals, ADK) rather than our own engine.

---

## 1. What it is

Viewport Evals checks what an agent **did**, not only what it said: which tools it called, in what order, with which
arguments, how many model round trips it took, what it cost, whether it asked for approval, which skills it loaded,
and whether the final answer holds up. Write tests in code (`trace()` plus plain `assert` / `expect`) or as YAML
cases. The first run records the model traffic; every run after, and every CI run, replays it: **your agent code
runs for real, the models do not**, so tests are offline, keyless, deterministic and take milliseconds. One case
spec gives identical verdicts in Python and TypeScript, proven by a shared conformance suite.

---

## 2. Quickstarts

### 2.1 Python (pytest-native)

```bash
uv add --dev viewport-evals
```

```python
# tests/test_refunds.py
from viewportai.evals import trace, lte
from app import support_agent

async def test_refunds_damaged_order():
    with trace() as t:
        reply = await support_agent.run("My order A-1001 arrived damaged.")

    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
    assert not t.called("delete_account")
    assert t.usage.cost_usd < 0.01
    assert "R-1001" in reply
```

```bash
pytest     # first run: calls the model, records tests/__fixtures__/test_refunds/test_refunds_damaged_order.fixture.json
pytest     # every run after, and always in CI: your code runs, model responses replay. No keys, milliseconds.
```

`async def` tests run without pytest-asyncio (the plugin drives them when no async plugin is active). LangGraph and
the OpenAI Agents SDK are captured with zero setup; other stacks take one line (section 9). A failure reads:

```
>   assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
E   AssertionError: issue_refund was called once, but no call matched:
E     call #1 args.amount: expected <= 100, got 142.5
E   tools: lookup_order > issue_refund > escalate_to_human | 3 model calls | 955 tokens | $0.0041
```

**YAML cases are pytest tests too.** Point Viewport Evals at your agent once:

```toml
# pyproject.toml
[tool.viewport.evals]
agent = "app:support_agent.run"      # a str -> str callable gets the prompt; otherwise it gets a CaseInput
```

```yaml
# evals/refund-happy-path.yaml        (a single-case file's id defaults to its file name)
input: "My order A-1001 arrived damaged. I want a refund."
expect:
  tools:
    exactly: [lookup_order, issue_refund]
    calls: [{ tool_name: issue_refund, args: { order_id: A-1001, amount: { lte: 100 } } }]
  budget: { tokens: 2000, cost_usd: 0.005 }
  output: { contains: "R-1001" }
```

```bash
pytest -m golden                     # tags are markers; node id evals/refund-happy-path.yaml::refund-happy-path
```

### 2.2 TypeScript (vitest plus CLI)

```bash
pnpm add -D @viewportai/evals && npx viewport-evals init     # adds the vitest setup file and an example case
```

```ts
// support.test.ts
import { trace, lte } from "@viewportai/evals";
import { supportAgent } from "./agent";

test("refunds a damaged order", async () => {
  const t = await trace(() => supportAgent.run("My order A-1001 arrived damaged."));

  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t.usage.cost_usd).toBeLessThan(0.01);
  expect(t.output).toContain("R-1001");
});
```

Matchers come from `setupFiles: ["@viewportai/evals/vitest"]` in `vitest.config.ts` (written by `init`; the entry is
listed in `sideEffects` so it is never tree-shaken). Record and replay work exactly as in Python.

**YAML cases from the CLI**, same case file:

```ts
// viewport.config.ts
import { defineConfig } from "@viewportai/evals";
import { supportAgent } from "./src/agent";

export default defineConfig({ evals: { agent: (input) => supportAgent.run(input.prompt) } });
```

```bash
npx viewport-evals run              # evals/**/*.yaml; records what is missing locally, replays everything in CI
npx viewport-evals run --watch      # edit YAML, see the verdict in milliseconds
```

```
PASS refund-happy-path  3ms
1 passed (replay) in 0.04s
```

Or run YAML cases under vitest: `describeCases("evals/**/*.yaml")` in any test file.

---

## 3. Core concepts

FOUNDATIONS 2.1 and 2.2 vocabulary, plus the in-code helper types Evals introduces: `Trace`, `Expect`, `CaseInput`,
`Check`, `Outcome`.

| Concept | Meaning in Evals |
|---|---|
| **Trajectory** | What happened (core, `trajectory/v1`). The only thing assertions read |
| **Trace** | A Trajectory being collected by a `trace()` scope. It exposes every Trajectory field (`events`, `output`, `error`, `latency_ms`) plus query helpers (`called`, `tool_names`, `usage`, `within`). `to_trajectory()` / `toTrajectory()` returns the plain data |
| **Case** | Input plus `expect`, authored in YAML or inline. Strict schema `evals/case/v1` |
| **Expect** | The expectations block. One shape in YAML, inline objects, `t.meets(...)` and `toMeet(...)` |
| **Agent** | A callable registered for YAML cases. Capture happens around it; it records nothing itself |
| **Run** | One execution of a case |
| **Fixture** | Everything recorded for one test or case: model exchanges (for replay) and trajectories (for rescore), `evals/fixture/v1` |
| **Mode** | `auto`, `replay`, `record`, `rescore`, `live` (section 5) |
| **Verdict** | Result of one case or test: status, passes vs required, per-run assertion results (`evals/verdict/v1`) |
| **Report** | Result of an invocation (`evals/report/v1`) |
| **Adapter** | Per-stack capture (section 9) and scripted model fakes (section 12) |
| **Judge** | Named grader for `judge` matchers; verdicts are cached in the fixture |

**One evaluation engine per language.** The pytest plugin, both CLIs, `describeCases`, the vitest matchers,
`t.meets()` and `t.called()` all call `evaluate(expect, trajectory, ctx) -> AssertionResult[]`.
`t.called("x", order_id="A")` is sugar for `{tools: {calls: [{tool_name: x, args: {order_id: A}}]}}`, so in-code and
YAML assertions cannot drift.

**Capture is ambient, evaluation is pure.** Adapters emit Events into core's ambient sink; `trace()` collects them.
`evaluate` is a pure function of (expect, trajectory, prices, judgment cache): no IO, no clock, no globals. That is
what makes byte-identical cross-language verdicts possible.

---

## 4. Case spec v1 (`evals/case/v1`)

Hand-written JSON Schema at `spec/schemas/evals/case/v1.json` (`$id`
`https://getviewport.com/schemas/evals/case/v1.json`), TS types and pydantic models generated (FOUNDATIONS 3.1).
Authored documents are strict: an unknown key is a `SpecError` with file, line, column and a did-you-mean that also
covers near-miss siblings (`called` vs `calls`). `viewport-evals schema --project` writes
`.viewport/case.schema.json`, the case schema merged with the project's registered plugin option schemas and agent
names, and `init` points the YAML modeline at it, so `use:` entries autocomplete with their options.

### 4.1 Top level

```yaml
$schema: https://getviewport.com/schemas/evals/case/v1.json   # optional
id: refund-happy-path      # [A-Za-z0-9][A-Za-z0-9._-]*; defaults to the file stem in a single-case file
description: Damaged item under the limit is refunded in one pass.
tags: [golden, refunds]    # pytest markers, --tag
agent: support             # optional when one agent is registered
skip: "upstream outage"    # true or a reason
xfail: "known: escalates on gold tier, #31"   # expected failure; an unexpected pass is reported
input: ...                 # 4.2
runs: 5                    # repetitions in live/record, default 1
pass_threshold: 0.8        # fraction of runs that must pass, (0, 1], default 1.0
min_passes: 4              # or an absolute count; mutually exclusive with pass_threshold
parallel_runs: false       # run repetitions concurrently (default sequential, so live mode can stop early)
retries: 2                 # re-run a crashed run (infra errors) only, never a failed assertion
timeout_ms: 30000
allow_empty: false         # true for agents that legitimately make no model call (section 5)
fixture: fixtures/refund.fixture.json   # override, relative to this file
expect: ...                # 4.3
```

A **suite file** is `{ $schema?, defaults?, cases: [...] }`. Merge rules: `tags` union; scalars case-wins; `expect`
merges one level deep per group with the case winning per key, **except negative lists (`not_called`, and
`approvals.not_called`), which union**, so a suite-level guard like `not_called: [delete_account]` can never be
silently dropped by a case; `use` concatenates. Pinned by conformance vectors.

### 4.2 Input

`input` is a string (one user prompt) or an object with **either** `prompt` **or** `turns`:

```yaml
input:
  messages: [{ role: system, content: "You are a support agent." }]   # prior history, optional
  turns: ["Hi", "It's order A-1001"]    # scripted user turns: the agent runs once per turn
  context: { tier: gold }               # free-form, passed through untouched
```

The agent receives `CaseInput { prompt, history, context, session, case_id, turn }` (TS adds `signal: AbortSignal`;
Python cancels through the task). `history` holds every message so far, including the agent's previous outputs as
assistant messages. `session` is a mutable dict that persists across the turns of one run, for agents that keep
their own conversation handle. The runner merges per-turn trajectories and sets each event's `turn`.

### 4.3 Expect

Every key produces named assertion results (`tools.exactly`, `budget.cost_usd`, `approvals.status.issue_refund`).
Names are stable API. Each result is `{ name, passed, message, expected?, actual?, score? }`; `score` (0 to 1) is
reported, never gated: sequence assertions report an LCS similarity so a near miss reads 0.83, and judge matchers
report the judge's score.

**Two count types, never confused (FOUNDATIONS 2.1).** A **Range** is a count: a number means exactly N, `{min, max}`
gives inclusive bounds (`model_calls`, `count`, `counts.*`, `len`). A **Budget** is a resource limit: a number
means at most N (`budget.*`). Budgets take only numbers. `validate` prints a hint for a bare number on
`model_calls` ("exactly 4; did you mean { max: 4 }?") because that is the common misreading.

#### Sequences: one vocabulary for tools, agents, skills, handoffs, approvals

`tools`, `agents`, `skills`, `handoffs` and `approvals` share **SequenceExpect** over a stream of names:

| Key | Passes when |
|---|---|
| `called: [a, b]` | each name appears at least once |
| `not_called: [c]` | none appears |
| `in_order: [a, b]` | these appear as a subsequence (others may be interleaved) |
| `exactly: [a, b]` | the full sequence equals this list |
| `unordered: [a, b, b]` | the full sequence is this multiset, any order |
| `only: [a, b]` | nothing outside this allow-list appears |
| `first: a` / `last: b` | first / last element |
| `count: Range` | total length |
| `counts: { a: Range }` | per-name count |

A bare list is shorthand for `called`. Streams: `tools` by `tool_call.tool_name`; `agents` by `agent.name`;
`skills` by `skill_load.skill`; `handoffs` by `handoff.to_agent`; `approvals` by `approval.tool_name`. One word,
`called`, everywhere.

#### `tools` (SequenceExpect plus)

```yaml
tools:
  exactly: [lookup_order, issue_refund]
  no_errors: true
  calls:
    - tool_name: issue_refund
      args: { order_id: A-1001, amount: { lte: 100 } }   # Matcher; plain objects match partially
      result: { jsonpath: { $.status: issued } }               # Matcher
      error: false                                          # ErrorExpect
      which: any      # any (default) | all | first | last | <n> (1-based): which calls are checked
      count: { min: 1 }   # optional: how many of the checked calls must match (Range); count: 0 = none may
      agent: support      # optional scope: only calls made under this agent
```

`which` selects the calls, `count` (when present) replaces the default "at least one" / "all" rule. The combinations
are pinned by vectors. `tool_name`, not `name`, because a call matcher is a partial match over the `tool_call`
event's own fields.

#### `model_calls: Range`

Round trips. A 2-step task that took 6 calls is a regression even with the right answer.

#### `budget`

`tokens` (input plus output), `input_tokens`, `output_tokens`, `cost_usd`, `latency_ms`. `input_tokens` includes cache
reads and writes (FOUNDATIONS 2.3). Cost uses each model call's `usage.cost_usd` when present, else the price table
(10.4); an unpriceable model fails `budget.cost_usd` naming the model, never silently zero. `latency_ms` is the
recorded wall clock (in replay too, so caching never fights latency budgets).

#### `output`

A Matcher, or a list of Matchers that must all pass. `json_schema` and `jsonpath` parse strings holding JSON (FOUNDATIONS 2.5);
a fenced json block is unwrapped first.

#### `error` (ErrorExpect)

```yaml
error: false                           # default: the run must not fail
error: true                            # it must fail, any way
error: { type: RateLimitError }        # Matcher on ErrorInfo.type
error: { message: { contains: "context length" } }
```

A strict object with keys `type` and `message`, each a Matcher, not a generic Matcher (section 17.1 explains the
collision this avoids). Same shape for `tools.calls[].error`. When `error` is false and the run failed, the verdict
carries one `error` result with the ErrorInfo and skips the rest, so a crash is never buried under secondary
failures.

#### `approvals` (SequenceExpect over tool names, plus)

```yaml
approvals:
  called: [issue_refund]                 # an approval was requested for each
  not_called: [lookup_order]
  status: { issue_refund: approved }     # every approval for that tool ended with this status
  before_side_effect: true               # each approved tool's first tool_call comes after its approval
```

#### `skills` (SequenceExpect plus `tokens: Budget` on the total `skill_load.tokens`)

#### `agents`, `handoffs` (SequenceExpect), and scoped expectations

```yaml
agents:
  called: [triage, support]
  within:
    support:                     # an Expect evaluated on the sub-trajectory under agent "support"
      tools: { only: [lookup_order, issue_refund] }
      model_calls: { max: 3 }
handoffs: { exactly: [support] }
```

#### `events` (any event type, including ones Evals does not know)

```yaml
events:
  - type: guardrail
    where: { triggered: true }   # Matcher over the event
    count: 0                     # Range, default { min: 1 }
```

#### `use` (assertion plugins)

```yaml
use:
  - no-pii                       # no options
  - max-words: { max: 80 }       # with options, validated against the plugin's schema at load time
```

A plugin not registered in the running language fails with `evals.plugin_not_found` naming the language.

#### Counting rules (pinned by conformance, documented in the reference)

- A tool call counts once, whether it succeeded or failed. `no_errors` and `calls[].error` look at failures.
- A call blocked before execution (HITL `deny`, a permission callback refusing) is **not** a `tool_call`; it is an
  `approval` (or framework) event. "It asked and was refused" never reads as "it ran".
- Tool calls the framework rejected before execution (unknown tool, invalid args) are `tool_call` events with
  `error.type = "invalid_tool_call"`: the model did try.
- Provider retries of a request that never returned are not model calls. A response later rejected by output
  validation is a model call.
- Subagent calls count in the parent trajectory; scope with `within` or `calls[].agent`.
- Multi-turn cases count across all turns.

### 4.4 Matchers

From core, unchanged (FOUNDATIONS 2.1, 2.5), plus Evals' async `judge` operator registered through core's operator
registry. Helpers build the same data with the same names in both languages: `lte(100)` returns `{"lte": 100}`;
also `regex`, `contains`, `any_of` / `anyOf`, `not_` / `not`, `is_` / `is` (the JSON type operator), `jsonpath`, `json_schema`, `judge`.
TS also exports them under `m` for people who prefer a namespace. Inline TS objects (`{ amount: { lte: 100 } }`)
are the same document. Vitest asymmetric matchers are not accepted inside Viewport matchers: one language.

### 4.5 Migration from `@viewportai/evals`

| Current | v1 | Why |
|---|---|---|
| `tools.calls[].name` | `tool_name` | match the trajectory field |
| `calls[].match` / `nth` | `which` | one selector; `match` was overloaded |
| `tools.order: [{before, after}]` | removed; use `in_order` | two near-identical rules confused users |
| `error: <matcher on string>` | ErrorExpect `{type, message}` | ErrorInfo is structured |
| `pass_threshold: 4` (count when >= 1) | `min_passes: 4`; `pass_threshold` is a fraction | `1` and `1.0` are equal in YAML 1.2, so `pass_threshold: 1` meant "one run" |
| `custom: [{use, with}]` | `use: [name, {name: options}]` | shorter, conventional |
| budget `{max: N}` | `N` | one spelling |
| JS regex; JSONPath `..`, `.*` | RE2; FOUNDATIONS subset | identical semantics in both languages |
| fixture `{version:1, case, runs}` | `evals/fixture/v1` | exchanges for replay, trajectory v1, judgments, staleness |
| `viewport-evals.config.mjs` | `viewport.config.ts`, `evals` key, jiti | FOUNDATIONS 7 |
| `fromFunction(fn, rec)` + `Recorder` | plain agent function + ambient capture | capture is automatic |
| `anthropicToolLoop`, `openaiToolLoop` | removed from the package; examples only | Evals captures loops, it does not ship one |
| replay = re-assert stored trajectory | `rescore`; `replay` now runs code | section 5 |

`viewport-evals migrate <glob>` rewrites cases and fixtures. Regexes that are not valid RE2 are reported, not changed.

---

## 5. Modes and the runner (identical semantics in both languages)

| Mode | Agent code | Models | Use |
|---|---|---|---|
| `replay` | runs | served from the fixture's recorded exchanges | CI (default under `CI=true`), everyday dev |
| `auto` | runs | replay when recorded, call and record when missing | local default |
| `record` | runs | real calls; fixture rewritten | after an intentional behavior change (`--rerecord`) |
| `rescore` | does not run | none | re-evaluate stored trajectories; imported production traces; stacks replay cannot reach |
| `live` | runs | real calls; nothing written | nightly and deploy gates with `runs` and thresholds |

`auto` only spends money on a test or case that has no fixture yet, which is exactly when a developer expects it.
CI never does (`replay` is strict: a missing fixture or an unmatched request is `error`). `VIEWPORT_EVALS_MODE`,
`--viewport-mode` (pytest) and `--mode` (CLI) select it.

**Per case or test:**

1. `skip` or `xfail` handling.
2. Load the fixture (all modes except `live`/`record`). Staleness: the fixture stores `case_hash` over canonical
   `{input, agent, runs}`; a mismatch is `evals.fixture_stale` (error in CI, warning locally, re-record in `auto`).
   Fewer recorded runs than `runs` is stale too.
3. Execute. In `replay`/`auto`/`record`/`live`, each run is `trace(agent, case_input)` per turn under the replay
   transport (section 6). A crash becomes `trajectory.error` plus the events captured so far. `retries` re-runs a
   crashed run when the case does not expect an error. `timeout_ms` aborts (AbortSignal / task cancel) and records
   `TimeoutError`. `live` stops early once the outcome is decided. `rescore` evaluates the stored trajectories.
4. **Silent capture is an error, not a pass or fail.** With trajectory expectations present and zero model calls
   captured, the run is `error`, `evals.nothing_captured`, with a diagnosis ("openai-agents is installed but tracing
   is disabled by OPENAI_AGENTS_DISABLE_TRACING"). `t.called()` in code has the same guard. Opt out with
   `allow_empty: true`.
5. Verdict: `required = min_passes ?? ceil(pass_threshold * total)`; `pass` when `passes >= required`.
6. `record` and `auto` write the fixture atomically (temp file plus rename) after redaction (FOUNDATIONS 8.3).

Statuses: `pass`, `fail`, `error` (could not evaluate), `skip`, `xfail`, `xpass`. Exit codes: 0 all passed, skipped
or xfailed; 1 any fail, error or xpass; 2 usage or spec errors.

Concurrency: a bounded case pool (default 4, `--concurrency`). In pytest, cross-test parallelism is pytest-xdist;
fixtures are per test so workers never share files.

**Python native runner.** `viewportai.evals` contains the full runner (`run_cases` / `arun_cases`), not a bridge to
Node. The pytest plugin collects `evals/**/*.yaml` via `pytest_collect_file` (one `CaseItem` per case, tags as
markers), wraps every test function so `trace()` scopes inside it get the test's fixture, runs `async def` tests
itself when no async plugin is active, and renders failures through `repr_failure` and
`pytest_assertrepr_compare` in the CLI's format. Options: `--viewport-mode`, `--rerecord` (alias for record),
`--viewport-accept`, `--viewport-report json=path`.

**Nondeterminism in code.** pytest: `@pytest.mark.viewport(runs=5, pass_threshold=0.8)` re-runs the test body and
reports `4/5 passed (need 4)`. TS: `test("x", repeat({ runs: 5, passThreshold: 0.8 }, async () => {...}))`, a
wrapper that works with any runner. Same semantics as YAML.

**Accepting expectations.** Write a placeholder and let a recording fill it:

```yaml
expect:
  tools: { exactly: ~ }        # filled from the recording by --accept, then reviewed in the diff
```

`viewport-evals run --accept` / `pytest --viewport-accept` fills `~` placeholders (`exactly`, `model_calls`,
`budget.*` rounded up with headroom from config) and never touches a written value. Authoring a trajectory test
becomes "run once, review the diff".

---

## 6. Fixtures, replay and record (`evals/fixture/v1`)

One fixture per YAML case (`<case dir>/__fixtures__/<id>.fixture.json`) or per test function
(`<test dir>/__fixtures__/<test file stem>/<test name>.fixture.json`; parametrized ids are slugged). FOUNDATIONS 7's
global `evals/__fixtures__/` is available through config. Canonical JSON (sorted keys, ECMAScript number printing,
2-space indent, trailing newline), so diffs are minimal and the trajectory part is byte-identical whichever language
wrote it.

```json
{
  "$schema": "https://getviewport.com/schemas/evals/fixture/v1.json",
  "id": "refund-happy-path",
  "case_hash": "sha256:4f1c...",
  "recorded_at": "2026-11-25T10:37:00.123Z",
  "recorder": { "package": "viewport-evals", "version": "0.1.0", "language": "python" },
  "runs": [
    {
      "exchanges": [
        { "key": "sha256:...", "host": "api.anthropic.com", "method": "POST", "path": "/v1/messages",
          "request": { "...": "canonical body, redacted" },
          "response": { "status": 200, "body": { "...": "..." } } }
      ],
      "trajectory": { "$schema": "https://getviewport.com/schemas/trajectory/v1.json", "...": "..." }
    }
  ],
  "judgments": { "sha256:9ab2...": { "judge": "default", "passed": true, "score": 0.9, "reason": "..." } }
}
```

**Replay at the model boundary.** Replay intercepts HTTP to model providers, so one mechanism covers every stack
that calls a provider in-process (openai, anthropic, LangGraph, OpenAI Agents SDK, Pydantic AI, AI SDK, Mastra):

- **Python:** an `httpx` / `httpx2` transport installed for the scope (both provider SDKs and most frameworks use
  httpx). `requests`, `aiohttp` and `boto3` are not recorded; strict replay blocks them at the socket layer.
- **Node:** a `fetch` interceptor (undici dispatcher plus `globalThis.fetch` wrap) and `node:http` / `node:https`
  (routed through a scope-owned loopback proxy) for the scope, with `net.Socket.prototype.connect` as the floor.
- **Subprocess stacks** (Claude Agent SDK runs a CLI child process): a local replay proxy on 127.0.0.1 and
  `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` pointed at it in the child's environment. The proxy speaks the same
  fixture format. The `claude-agent-sdk` adapter wires this.
- **Hosts:** hosted provider and gateway hosts by default (OpenAI, Anthropic, Gemini, Azure OpenAI and AI Foundry,
  Bedrock, Vertex, OpenRouter, Portkey, Groq, Mistral, Together, Fireworks, DeepSeek, xAI, Cerebras), plus
  configured `replay.hosts`, plus the base URL host of any `wrap()`ed client.
- **Fail closed:** in `replay`, a connection with no recording that is not in `replay.allow_hosts` (loopback
  included) is refused at the lowest layer each language exposes and errors the case with `evals.replay_blocked`;
  verdicts and the report count `blocked`. Under `CI` a config `mode` that calls models needs `ci_override`.
- **Fidelity:** recording serves the provider's exact bytes; only the stored copy is masked. Binary bodies are
  stored as base64 (`encoding: "base64"`) and JSON whose numbers would not round-trip is stored as raw text.
- **Matching:** key = method, host, path and the canonical request body minus volatile fields (`metadata.user_id`,
  `stream_options`, request ids; extensible with `replay.ignore`), so tool definitions and messages are part of the
  key, like Inspect's cache. Identical keys replay in recorded order. A miss in `replay` is `error`,
  `evals.recording_miss`, with a diff against the closest recorded request ("messages[3].content changed").
- **Streaming:** SSE responses are recorded as event lists and replayed chunk by chunk, so streaming code paths run.
- **Side-effecting tools** run for real during replay unless you fake them: `fake_tool(...)` (section 12), or opt in
  to `replay.tools: [issue_refund]`, which records tool results through core's `ToolMiddleware` and serves them on
  replay. Tools that are pure functions need nothing.
- **Redaction:** auth headers are never stored; API-key and bearer patterns in bodies are masked; a `redact` hook
  runs before write.
- **Portability:** trajectories are portable across languages by construction. Exchanges are tagged with the
  recorder language; cross-language replay of exchanges is best effort (SDKs send different defaults), which is
  why the conformance suite works on trajectories (section 7).

`rescore` uses `runs[].trajectory` only, which is also what `viewport-evals import` writes from OTel or production
traces. Judge verdicts are cached in `judgments` keyed by hash(judge, rubric, value): a hit is used; a miss calls
the judge in `auto`/`record`/`live` and is `evals.judgment_missing` in `replay`/`rescore`. CI defaults to `replay`,
so no surprise model calls; a `--mode live` gate judges because it asked to.
`FixtureStore` (`read`, `write`) is pluggable; files are the default.

---

## 7. Cross-language conformance

Goal: any case plus any trajectory gives **byte-identical normalized verdict JSON** in Python and TS, including
assertion names, order and messages; and the same scripted agent captured through the same adapter in each language
gives the same trajectory.

### 7.1 Vectors

```
spec/conformance/
  verdicts/<area>/<name>.yaml       # evaluation: case + trajectories -> expected verdict
  load/valid/<name>.yaml            # case files that load, with the expected normalized (defaults-merged) case
  load/invalid/<name>.yaml          # case files that fail, with expected SpecIssues (code, path, line, column)
  runner/<name>.yaml                # thresholds, early stop, retries, staleness, xfail, defaults merge
  capture/<adapter>/<name>.yaml     # a script run through an adapter -> expected normalized trajectory
  fixtures/<name>.fixture.json      # canonical JSON round trip: read then write is byte-identical
```

An evaluation vector:

```yaml
description: calls[].which all reports the first failing call
case:
  id: v
  input: x
  expect:
    tools:
      calls: [{ tool_name: search, args: { q: { regex: "^a" } }, which: all }]
prices: { toy: { input: 1, output: 5 } }
judge: { script: [{ passed: true, score: 0.8 }] }   # scripted judge, optional
plugins: [conformance/always-pass]                  # built-in conformance plugins only
trajectories: [ { events: [...], output: "..." } ]
expected:
  status: fail
  passes: 0
  required: 1
  runs:
    - passed: false
      assertions:
        - name: tools.calls[0](search)
          passed: false
          message: 'call #2 of 2: args.q: expected to match /^a/, got "bq"'
          expected: { regex: "^a" }
          actual: "bq"
```

Capture vectors run the same `script` (section 12) through e.g. the `langgraph` adapter in Python and TS and pin the
normalized trajectory (ids, timestamps and latencies normalized), so "Python LangGraph and TS LangGraph capture the
same events" is a tested property, not a hope.

### 7.2 Normalization and messages

The verdict JSON is `evals/verdict/v1` minus non-deterministic fields (`duration_ms`, `recorded_at`, absolute paths),
in core's canonical JSON. Messages are part of the contract: both languages render them from one versioned message
catalog (`spec/messages/v1.yaml`, templates with typed slots, numbers through core's ECMAScript printer). Changing
wording is a catalog version bump, never a silent break.

### 7.3 Harness

- Each language's test suite loads every vector and diffs against `expected`.
- `make conformance` also runs both implementations in emit mode (`viewport-evals conformance --emit`, hidden) and
  diffs the outputs against each other, so a wrong `expected` cannot hide a divergence.
- Coverage rule, checked in CI: every schema key and every error code and catalog message has at least one passing
  and one failing vector.
- Seed: the current 75 TS tests are mined for vectors before the TS code is refactored onto core.

---

## 8. The in-code API

| | Python | TypeScript |
|---|---|---|
| Scope | `with trace() as t:` / `async with trace() as t:` | `const t = await trace(async () => ...)`; `t.output` is the callback's return value |
| Explicit sink | `trace(sink=s)` | `trace(fn, { sink })` |
| Test fixture | `trajectory` (a Trace around the whole test) | `test` from `@viewportai/evals/vitest` with a `trajectory` fixture (`test.extend`; phase 2 spikes AsyncLocalStorage propagation through vitest fixtures, and drops it if unreliable) |
| Output | `t.output`: reported by the framework adapter's run-end event, else `None`; assert on your own return value | `t.output` |
| Error | `t.error: ErrorInfo \| None` | `t.error?: ErrorInfo` |
| Plain data | `t.to_trajectory()` | `t.toTrajectory()` |
| Tool names | `t.tool_names` | `t.toolNames` |
| Tool calls | `t.tool_calls`, `t.calls("issue_refund")` | `t.toolCalls`, `t.calls("issue_refund")` |
| Model calls | `t.model_calls` | `t.modelCalls` |
| Usage | `t.usage.tokens / input_tokens / output_tokens / cost_usd` | `t.usage.tokens` ... (wire keys) |
| Called? | `t.called(tool, /, args=None, **args) -> Check` | `t.called(tool, args?) -> boolean` |
| Full expect | `t.meets({...}) -> Verdict`, `await t.ameets({...})` | `await t.meets({...})` |
| Approvals, skills | `t.approvals`, `t.skills` | `t.approvals`, `t.skills` |
| Sub-trajectory | `t.within("support")` | `t.within("support")` |

`called` takes the tool positionally only, so tool arguments named `tool` work, and `args={"order-id": ...}` covers
keys that are not identifiers. `Check` and `Verdict` are truthy objects whose `repr` is the explanation, so
`assert t.called(...)` and `assert t.meets(...)` print why. Python `meets` is sync and uses cached judgments; if a
judge would need IO it raises `evals.judge_needs_async` pointing at `ameets`. `t.usage.cost_usd` raises
`evals.unpriced_model` instead of returning a wrong number.

Vitest matchers (all support `.not`): `toHaveCalledTool(name, args?)`, `toHaveModelCalls(range)`,
`toBeWithinBudget(budget)`, `toHaveRequestedApproval(tool)`, `toHaveLoadedSkill(name)`, `toMeet(expect)`. Tool
sequences use plain `expect(t.toolNames).toEqual([...])`, the same as Python's `==`. Types augment vitest's
`Assertion` interface. `@viewportai/evals/jest` shares the implementation.

---

## 9. Capture adapters

Preference order (FOUNDATIONS 8.1): framework adapter, client wrapper, span ingestion. Every adapter only emits into
the ambient sink, is a no-op outside a `trace()` scope, and accepts an explicit `sink`.

**Activation.** The first `trace()` (and the pytest plugin at startup) calls `instrument("auto")`: every adapter
whose framework is importable **and** whose hook is additive and global-safe is installed. Adapters that patch a
client class are never automatic. Configure with `[tool.viewport.evals] instrument = [...]` / `false`, TS
`evals.instrument`.

**Dedupe.** A framework adapter and a client wrapper can see the same model call. Model calls carry the provider
response id (17.1 proposes a `response_id` field), and the trace keeps the event from the higher-level source
(framework over client over spans), filling missing usage fields from the other. Without an id, a lower-level event
inside a framework span with the same model and token counts is dropped. Scripted fakes emit their own model calls
with synthetic response ids, so they dedupe the same way.

### 9.1 Adapter table (versions verified against published packages on 2026-11-25)

"Auto" means installed by `instrument("auto")`. "Explicit" means one line, because the stack has no global registry
or the only global path would override user configuration.

| Slug | Lang | Pinned (tested against) | Mechanism | Activation | Fake target (section 12) |
|---|---|---|---|---|---|
| `langgraph` | Py | langchain-core 1.8.4, langgraph 1.2.24 | `BaseCallbackHandler` (`run_inline = True`) attached through `langchain_core.tracers.context.register_configure_hook(var, inheritable=True)`; `trace()` sets the contextvar. Model calls from `on_chat_model_start` / `on_llm_end` (`usage_metadata` with `input_token_details.cache_read/cache_creation`); tools from `on_tool_start` (`tool_call_id` kwarg), `on_tool_end` (`ToolMessage.status == "error"` is a failed call), `on_tool_error`; subgraphs and agent nodes from `on_chain_*` as `agent` spans | Auto | `.langgraph()`: `BaseChatModel` with `bind_tools`, scripted `AIMessage.tool_calls` + `usage_metadata` |
| `langgraph` | TS | @langchain/core 1.5.1, @langchain/langgraph 1.7.5 | Same handler (`handleChatModelStart`, `handleLLMEnd`, `handleToolStart` 8th arg `toolCallId`, `handleToolEnd/Error`) via `registerConfigureHook({ contextVar, inheritable: true })` + `setContextVariable` inside the trace's AsyncLocalStorage scope. `trace()` awaits `awaitAllCallbacks()` before returning | Auto | `.langgraph()`: `FakeStreamingChatModel`-compatible, tool-call chunks |
| `claude-agent-sdk` | Py | claude-agent-sdk 0.2.189 | `capture(options)` merges `HookMatcher`s for `PreToolUse`, `PostToolUse` (`duration_ms`), `PostToolUseFailure` (`error`), `SubagentStart/Stop`, and wires the replay proxy env; the message iterator is wrapped: `AssistantMessage` deduped by `message_id` gives model calls (input and cache tokens per step; output reconciled from `ResultMessage.model_usage`), `ResultMessage` gives output, `total_cost_usd`, error subtype; nesting from `parent_tool_use_id` | Explicit: `query(prompt, options=capture(options))` | `.claude_agent_sdk()`: scripted Anthropic HTTP fake behind the proxy (the SDK's `Transport` is internal API) |
| `claude-agent-sdk` | TS | @anthropic-ai/claude-agent-sdk 0.3.332 | Same: merge `options.hooks`, wrap the `Query` generator, dedupe `SDKAssistantMessage` by `message.id`, honor `supersedes`; `SDKResultMessage` for cost (`total_cost_usd`, `modelUsage[m].costUSD`), turns, error subtype | Explicit: `query({ prompt, options: capture(options) })` | `.claudeAgentSdk()`: same HTTP fake |
| `openai-agents` | Py | openai-agents 0.26.0 | `TracingProcessor` via `add_trace_processor` (keeps user exporters): `ResponseSpanData.usage` / `GenerationSpanData.usage`, `FunctionSpanData` + `span.error` for tools (the default tool error function hides the exception from hooks), `AgentSpanData`, `HandoffSpanData`, `GuardrailSpanData`. Function spans lack the call id; a `RunHooks` bridge adds it when passed (`run_hooks()`). Detects `OPENAI_AGENTS_DISABLE_TRACING` for the `nothing_captured` diagnosis | Auto | `.openai_agents()`: the SDK's own `agents.testing.ScriptedModel` |
| `openai-agents` | TS | @openai/agents 0.22.0 | `addTraceProcessor`, same mapping; per-call usage from `response` spans or `result.rawResponses[i].usage`. Tracing is off when `NODE_ENV=test` (vitest sets it): the adapter enables it inside trace scopes and restores it | Auto | `.openaiAgents()`: own `Model` (`getResponse`, `getStreamedResponse`) |
| `ai-sdk` | TS | ai 7.0.181 (v6 via middleware) | `registerTelemetry(integration)` (global, survives duplicate copies of `ai`): `onLanguageModelCallEnd` (usage with `inputTokenDetails.cacheReadTokens/cacheWriteTokens`, `responseId`), `onToolExecutionStart/End` (`tool-error` outputs), `onStepEnd` for invalid tool calls that never execute, `onStart/onEnd/onError`. Per-call `telemetry.integrations` replace globals, so `viewportTelemetry()` is exported for that case. v6: `wrapLanguageModel({ middleware: captureMiddleware() })` | Auto (v7), explicit (v6) | `.aiSdk()`: `MockLanguageModelV4` from `ai/test` |
| `mastra` | TS | @mastra/core 1.86.0, @mastra/observability 1.24.3 | `ObservabilityExporter` (`span_ended`) mapping `model_generation`, `tool_call`, `mcp_tool_call`, `agent_run` | Explicit: `observability: viewportObservability()`. Beta until span field names are pinned by capture vectors | AI SDK mock (Mastra accepts model specs v1 to v4) |
| `pydantic-ai` | Py | pydantic-ai 2.74.0 | `AbstractCapability`: `wrap_model_request` (`ModelResponse.usage` inclusive `input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `provider_response_id`), `wrap_tool_execute` / `on_tool_execute_error`, `on_run_error` | Explicit: `Agent(..., capabilities=[capture()])` (no global registry; `Agent.instrument_all` would override the user's logfire setup) | `.pydantic_ai()`: `FunctionModel` |
| `anthropic` | Py, TS | anthropic 2.14.0, @anthropic-ai/sdk 1.14.0 | `wrap(client)`: per-instance idempotent patch (Py) / `Proxy` (TS) of `messages.create`, `messages.stream`, `beta.messages.create` (covers the beta tool runner). Normalizes `input_tokens += cache_read + cache_creation`. Streams are teed; TS keeps the `APIPromise` so `.withResponse()` works. Tool calls from `tool_use` blocks paired with the next request's `tool_result` (`is_error`) | Explicit: `wrap(client)`, or `instrument("anthropic")` to patch the class | `.anthropic()`: fake client returning scripted `Message`s |
| `openai` | Py, TS | openai 3.59.0, openai 7.64.0 | Same for `chat.completions.create` (usage `prompt_tokens_details.cached_tokens`; streaming usage only with `stream_options.include_usage`, which the wrapper never injects: it warns) and `responses.create` (usage on `response.completed`) | Explicit | `.openai()`: Chat Completions and Responses fake |
| `otel` | Py, TS | Py opentelemetry 1.45.2; TS @opentelemetry/api 1.10.0, sdk-trace-base 2.12 or sdk-trace 3.1 | `span_processor()`: a structural `SpanProcessor` the user adds to their provider, mapping by `gen_ai.operation.name` (`chat`, `execute_tool`, `invoke_agent`), falling back to OpenInference `openinference.span.kind` and the AI SDK legacy `ai.*` names; reads both `gen_ai.usage.cache_write.input_tokens` and `cache_creation.input_tokens`. Files: `viewport-evals import` (OTLP JSON). The SDK is never a dependency | Explicit | n/a |

GenAI semconv moved to `open-telemetry/semantic-conventions-genai` (v0.1.0, 2026-11-21) and every attribute is still
Development, so the attribute map is data (overridable), not code.

Version policy: each adapter declares a supported range as an optional peer (TS) or extra (Python); CI tests the
floor and the latest. Outside the range: one warning, then best effort.

Sources: langchain_core `callbacks/base.py` and `tracers/context.py`; code.claude.com/docs/en/agent-sdk (typescript,
hooks, cost-tracking); openai.github.io/openai-agents-python/tracing and openai-agents-js/guides/tracing;
ai-sdk.dev/docs/ai-sdk-core (telemetry, middleware, testing, migration-guide-7-0); mastra.ai/docs/observability;
ai.pydantic.dev (capabilities, models.function); github.com/open-telemetry/semantic-conventions-genai.

---

## 10. Extension points

Interfaces plus a registry by name (FOUNDATIONS 5). TS registers in `viewport.config.ts`; Python with decorators in
any imported module (conftest) or entry points (`viewportai.evals.assertions`, `.judges`, `.reporters`).

### 10.1 Assertion plugins

```python
class MaxWords(BaseModel):
    max: int

@evals.assertion("max-words")
def max_words(t: Trajectory, options: MaxWords) -> evals.Outcome:
    n = len(str(t.output).split())
    return evals.Outcome(n <= options.max, f"{n} words")
```

```ts
export default defineConfig({ evals: { assertions: {
  "max-words": defineAssertion({
    options: z.object({ max: z.number() }),        // any Standard Schema
    check: ({ trajectory, options }) => ({ passed: words(trajectory.output) <= options.max }),
  }),
} } });
```

Options are validated at load time, so a bad option is a `SpecError` with a line number. Return a bool or an
Outcome, sync or async. A throwing plugin is a failed assertion with the exception message, never a crashed run.

### 10.2 Judges

`Judge = (value, spec, ctx) -> JudgeVerdict { passed, score?, reason? }`. `llm_judge(complete=...)` /
`llmJudge({ complete })` builds one from any completion function; Evals never calls a model on its own.
`judge: strict` picks a named judge. Cached in fixtures (section 6).

### 10.3 Reporters

`pretty`, `json` (`evals/report/v1`), `junit`, `markdown` (PR comment sized), `github` (annotations and step summary,
automatic under `GITHUB_ACTIONS=true`). Interface: `on_run_start`, `on_case_done(verdict)`, `on_run_end(report)`.
The JSON report is identical across languages.

### 10.4 Pricing

A dated price table (USD per million tokens: `input`, `output`, `cache_read`, `cache_write`; `as_of` and a `source`
URL per provider) shipped as data and read by both languages, so cost assertions agree. Overrides merge on top
(`pricing` in config). Lookup: exact id, then provider prefix stripped, then longest prefix. Per call: reported
`usage.cost_usd` if present, else `(input - cache_read - cache_write) * input + cache_read * cache_read_price +
cache_write * cache_write_price + output * output_price`. The current code adds cache reads on top of
`input_tokens`, which double counts under FOUNDATIONS 2.3; fixed here. `Pricing` is an interface for a live source.

### 10.5 Agents and stores

Python: `agent = "module:attr"` (or `agents = { name = "module:attr" }`) in pyproject, or `@evals.agent`. TS: `agent` /
`agents` in config. `FixtureStore` and the replay transport's host list are pluggable.

---

## 11. CLI (both languages ship `viewport-evals`)

Decision: **Python ships the same CLI**, on the native runner (not on pytest), with identical commands, flags, exit
codes and reports. Python users without pytest (scripts, CI steps) get the full tool. In a mixed repo,
`npx viewport-evals` and `uv run viewport-evals` are unambiguous and agree.

| Command | Does |
|---|---|
| `run [globs...]` | `--mode`, `--rerecord`, `--tag`, `--exclude-tag`, `--grep`, `--reporter name[=path]`, `--concurrency`, `--accept`, `--watch`, `--bail` |
| `validate [globs...]` | load and validate, SpecIssues with file:line:col and hints |
| `show <fixture>` | tree view of a recorded run: agents, model calls, tools, approvals, cost |
| `import <trace> --case <id>` | OTLP JSON, OpenInference, trajectory or JSONL into a fixture (`--append`) |
| `migrate [globs...]` | upgrade `@viewportai/evals` cases and fixtures |
| `schema [case\|fixture\|report] [--project]` | print or write JSON Schemas |
| `init` | example case, config stub, vitest setup (TS) or pyproject section (Python), CI workflow |

---

## 12. Testing helpers: scripted model fakes

Subpath `testing` (FOUNDATIONS 9). One neutral script, many targets named by integration slug:

```python
from viewportai.evals.testing import script, tool_call, tool_error, turn, reply, when, fake_tool

model = script(
    tool_call("lookup_order", order_id="A-1001"),
    turn(tool_call("check_stock", sku="X"), tool_call("check_policy", tier="gold")),   # parallel calls
    when(lambda req: "gold" in str(req.messages), reply("Gold members get instant refunds.")),
    reply("Refund R-1001 issued."),
)
agent = Agent(model=model.openai_agents())   # .langgraph() .pydantic_ai() .anthropic() .openai() .claude_agent_sdk()
...
model.assert_consumed()

issue_refund = fake_tool("issue_refund", returns={"refund_id": "R-1001"})   # a core Tool that records its calls
```

```ts
import { script, toolCall, reply, fakeTool } from "@viewportai/evals/testing";
const model = script(toolCall("lookup_order", { order_id: "A-1001" }), reply("Refund R-1001 issued."));
await generateText({ model: model.aiSdk(), tools, prompt });   // .openaiAgents() .langgraph() .anthropic() .openai()
```

- Usage is computed when omitted (deterministic token estimate) and overridable per turn, so budget tests are stable.
- Running past the end raises `evals.script_exhausted` with the unexpected request.
- `tool_error(...)` scripts a model turn that triggers a tool failure; `fake_tool(..., raises=...)` scripts the tool.
- Fakes emit their own `model_call` events (with synthetic response ids), so unwrapped clients never trip
  `nothing_captured`.
- `script.from_fixture(path, run=0)` turns a recording into a fake.
- Also: `FakeClock`, `SequentialIds`, trajectory builder (from core), `fake_judge(...)`, in-memory `FixtureStore`.

---

## 13. Module map

### 13.1 TypeScript (`ts/`, npm `@viewportai/evals`)

```
src/
  index.ts                 trace, Trace, defineConfig, defineAssertion, matcher helpers (+ m), runCases, types
  case/      schema.ts (generated types + ajv standalone validator) load.ts defaults.ts select.ts accept.ts
  expect/    evaluate.ts sequence.ts tools.ts budget.ts output.ts error.ts approvals.ts skills.ts agents.ts
             events.ts plugins.ts messages.ts (catalog renderer)
  run/       runner.ts modes.ts thresholds.ts pool.ts timeouts.ts repeat.ts
  fixture/   format.ts file-store.ts redact.ts hash.ts
  replay/    fetch-interceptor.ts proxy-server.ts match.ts sse.ts
  trace/     trace.ts view.ts dedupe.ts instrument.ts
  pricing/   table.ts cost.ts
  judge/     llm-judge.ts cache.ts
  report/    pretty.ts json.ts junit.ts markdown.ts github.ts
  config/    load.ts (jiti, lazy) resolve.ts
  cli/       main.ts commands/*.ts watch.ts
  vitest/    setup.ts matchers.ts describe-cases.ts test.ts   -> @viewportai/evals/vitest
  jest/      index.ts                                         -> @viewportai/evals/jest
  testing/   script.ts targets/*.ts fake-tool.ts              -> @viewportai/evals/testing
  ai-sdk/ claude-agent-sdk/ openai-agents/ langgraph/ mastra/ anthropic/ openai/ otel/   -> one subpath each
```

Runtime deps: `@viewportai/core`, `tinyglobby`, `undici` (replay), `jiti` (CLI, lazy). Frameworks are optional
peers. Zod is no longer a runtime dependency (Standard Schema for user schemas).

### 13.2 Python (`python/`, PyPI `viewport-evals`, import `viewportai.evals`)

```
src/viewportai/evals/
  __init__.py              trace, Trace, agent, assertion, judge, CaseInput, Verdict, Outcome, matcher helpers
  _case/   schema.py (generated pydantic) load.py defaults.py select.py accept.py
  _expect/ evaluate.py sequence.py tools.py budget.py output.py error.py approvals.py skills.py agents.py
           events.py plugins.py messages.py
  _run/    runner.py modes.py thresholds.py
  _replay/ httpx_transport.py proxy_server.py match.py sse.py
  _trace.py _instrument.py _dedupe.py
  fixtures.py pricing.py judges.py reporters/ config.py (pyproject [tool.viewport.evals])
  cli.py                   console script viewport-evals
  pytest_plugin.py         pytest11 entry point; never imported by __init__
  testing.py               script(), fake_tool(), fakes
  langgraph.py claude_agent_sdk.py openai_agents.py pydantic_ai.py anthropic.py openai.py otel.py
  py.typed
```

Runtime deps: `viewport-core`, `pydantic>=2.7`, `httpx` (replay). pytest is not a dependency. Extras per framework:
`[langgraph]`, `[openai-agents]`, `[claude-agent-sdk]`, `[pydantic-ai]`, `[otel]`.

---

## 14. Parity table

| Concept | TypeScript | Python |
|---|---|---|
| Scope | `await trace(fn, opts?)` | `with trace(sink=None) as t` |
| Test fixture | `test` with `trajectory` from `@viewportai/evals/vitest` | `trajectory` |
| Called | `t.called("x", { a: 1 })` | `t.called("x", a=1)` |
| Calls to a tool | `t.calls("x")` | `t.calls("x")` |
| Full expect | `await t.meets(expect)`, `expect(t).toMeet(expect)` | `t.meets(expect)`, `await t.ameets(expect)` |
| Tool sequence | `expect(t.toolNames).toEqual([...])` | `assert t.tool_names == [...]` |
| Matcher helpers | `lte(100)`, `regex("^R-")` (also `m.*`) | `lte(100)`, `regex("^R-")` |
| Repetitions | `repeat({ runs, passThreshold }, fn)` | `@pytest.mark.viewport(runs=..., pass_threshold=...)` |
| Register agent | `defineConfig({ evals: { agent } })` | `agent = "module:attr"` or `@evals.agent` |
| Assertion plugin | `defineAssertion({ options, check })` | `@evals.assertion("name")` |
| Judge | `llmJudge({ complete })` | `llm_judge(complete=...)` |
| YAML as tests | `describeCases(glob)` | automatic collection |
| Run API | `runCases(cases, { mode })` | `run_cases(cases, mode=...)`, `await arun_cases(...)` |
| Config | `viewport.config.ts` `evals` key | `[tool.viewport.evals]` |
| Env | `VIEWPORT_EVALS_MODE` | same |
| CLI | `viewport-evals` | `viewport-evals` |
| Fakes | `script(...).aiSdk()` | `script(...).openai_agents()` |
| Adapter subpath | `@viewportai/evals/openai-agents` | `viewportai.evals.openai_agents` |
| Errors | `CaseLoadError`, `FixtureError`, `ReplayMissError` (all `SpecError`/`ViewportError`) | same names |

---

## 15. Out of scope for v0.1

- Recording `requests` / `aiohttp` / `boto3` model traffic in Python (httpx only; strict replay blocks them), and
  gRPC providers.
- Hosted dashboards, history and trend charts. Reports are files; history is your CI.
- Dataset management, synthetic case generation, red teaming.
- Statistical significance across model versions (pass rates, not p-values).
- Go and other languages.

---

## 16. Storage, concurrency, scale

Stateless evaluation; state is fixtures on disk (or a `FixtureStore`). Writes are atomic per fixture and fixtures
are per case or per test, so parallel workers never contend. The replay transport is scoped per trace (contextvar /
AsyncLocalStorage), so concurrent tests replay independently. The proxy server is per process with per-scope
routing by a header injected into the child environment. Large runs stream trajectories to `*.trajectory.jsonl`.
Bounded concurrency everywhere, with `--concurrency` and `parallel_runs`.

---

## 17. Deviations from FOUNDATIONS and requests to core

### 17.1 Proposed FOUNDATIONS changes (for the packages lead; not edited here)

1. **Modes.** FOUNDATIONS 2.2 lists `replay`, `record`, `live`. Proposal: `replay` (code runs, model responses from
   the fixture), `auto` (local default: replay, record what is missing), `record`, `rescore` (re-evaluate stored
   trajectories, no code), `live`. FOUNDATIONS 7's "in CI Evals defaults to replay and a missing fixture fails" stays
   true. The Fixture term changes from "a recorded trajectory file" to "recorded model exchanges and trajectories".
2. **Matcher `type` operator collides with user data.** "An object whose keys are all operators is an operator
   object" makes `args: { type: refund }` parse as the `type` operator with an invalid value, and makes ErrorInfo's
   `type` key unmatchable by partial object. Proposal: rename the operator to `is` (`{ is: string }`). Evals'
   ErrorExpect avoids the problem either way.
3. **`turn` on events.** Undefined in 2.3. Proposal: `turn` = conversation (user) turn index; add optional `step` =
   model round trip within a turn.
4. **`response_id` on `model_call`** for cross-adapter dedupe (HITL and Context will emit too).
5. **Async matcher operators.** Core's Matcher needs a registry for async operators (`judge`), with sync evaluation
   failing clearly when one is present.
6. **Pricing data in core**, so HITL cost thresholds reuse it. Evals owns the cost assertions.
7. **Canonical JSON with indent.** Core exposes `canonical_json(value, indent=2)` for fixtures and verdicts.
8. **Pytest fixture naming (section 9 of FOUNDATIONS).** Evals' `trajectory` fixture yields a `Trace`, which exposes
   every Trajectory field, so it still "gives a trajectory". No change needed if the lead agrees with that reading.
9. **`invalid_tool_call` error type** as a shared ErrorInfo code for tool calls rejected before execution.

### 17.2 What Evals needs from core

`Trajectory` and Event types plus validators; `match(matcher, value, ctx)` returning structured failures
`{path, expected, actual, code}` (not strings, so Evals' catalog renders messages); `in_range`, `within_budget`;
`load_yaml(text, file)` with positions; `SpecError` / `SpecIssue`; `trace()` scope and `emit(event)`; `ToolMiddleware`;
`Clock`, ids; canonical JSON; testing builders.

---

## 18. Decisions by the packages lead (2026-11-25)

- Product renamed **Viewport Evals**: npm `@viewportai/evals`, CLI `viewport-evals`, PyPI `viewport-evals`, import
  `viewportai.evals`, config key `evals`, `[tool.viewport.evals]`, env `VIEWPORT_EVALS_*`, error codes `evals.*`,
  schema ids `evals/<doc>/v1`, OTel `viewport.evals.*`, docs slug `evals`. pytest fixtures keep their names.
- `auto` is the local default; under `CI=true` the default is `replay` and a missing fixture fails. Runs that call a
  model print that they recorded and spent money.
- httpx-only interception in Python v0.1, documented; a replay-mode request the fixture cannot serve fails loudly.
- Cross-language HTTP replay is best effort; trajectories are fully portable.
- Python ships `viewport-evals` on the native runner with the same flags and output.
- The price table is a shared data file with `as_of` and a source URL, owned by Evals (not core) for v0.1.
- Core matcher operator renames: `type` -> `is`, `path` -> `jsonpath`, `length` -> `len`, `schema` -> `json_schema`;
  `fields` exists for field names that collide with operators; mixed operator/field objects are a load error.
- Core adds `turn` (conversation turn), `step` (model round trip within a turn) and `response_id` on `model_call`.
- No async operator registry: core's judge hook is enough. Core provides `stableJson(value, { indent })`, used for
  fixtures. `invalid_tool_call` is an Evals error code. The `trajectory` fixture yielding a `Trace` is confirmed.

## 18a. v1 interface decision: every wait goes through the Clock (2026-11-25, packages lead)

Core's `Clock` gains one required member before v0.1 ships, because adding it later would break user-written clocks:
TS `sleep(ms, signal?): Promise<void>` (rejects with `signal.reason` on abort), Python `async def sleep(ms)`
(cancelled with its task). Evals routes `timeout_ms` and every other wait through `clock.sleep`, so a fake clock fires
timeouts without real waiting (long-horizon and durable workflows). Until core ships it, Evals falls back to a real
timer for clocks without `sleep` (`ts/src/util.ts` `sleepOn`). Requested in `_work/core-requests.md`. Nothing else
from the simulated-world direction is in v0.1.

## 19. API review log

Reviewed by an api-designer subagent on 2026-11-25. Accepted and applied:

- Model-boundary replay in v0.1 (HTTP interception plus a local proxy for subprocess stacks), `auto` as the local
  default, the old behavior renamed `rescore`. In-code tests are now offline in CI.
- `async def` tests run without an async plugin; the quickstart asserts on the agent's return value.
- `toSatisfy` (collides with vitest's built-in) renamed `toMeet`; `t.check` renamed `t.meets`, plus `ameets`.
- `called(tool, /, args=None, **kw)`; new `t.calls(tool)`.
- Wire key `pass` renamed `passed`; verdict counts are `passes` / `required`.
- TS repetitions through `repeat(...)` instead of a callback matcher; vitest `trajectory` fixture via `test.extend`
  (spike first).
- Fake targets named by slug (`.langgraph()`, not `.langchain()`); `tool_error`, parallel `turn`, `when`,
  `assert_consumed`, `script_exhausted`, auto usage, fakes emit their own events; `fake_tool`.
- `custom: [{use, with}]` flattened to `use: [name, {name: options}]`.
- `--watch`, `--accept` with `~` placeholders, `schema --project`.
- `calls[].match`/`nth` replaced by `which`; `events[].match` is `where`; `order` dropped; budget `{max}` dropped;
  negative lists union across suite defaults; `unordered` added; `xfail` added; `prompt` and `turns` exclusive;
  `CaseInput.history` and `session`; recorded runs fewer than `runs` is stale; `approvals` is a SequenceExpect with
  `status` meaning "every".
- Capture conformance vectors; versioned message catalog.
- Bare matcher helpers in both languages; vitest setup via `setupFiles` and `sideEffects`; id defaults to the file
  stem; one-line `agent = "module:attr"` in pyproject; Trace exposes Trajectory fields so the fixture name holds.
- Contradictions fixed: new helper nouns listed, `allow_empty` and `parallel_runs` in the schema, `t.output`
  defined, fixture location stated.

Not taken:

- Bare `--record` pytest flag: kept namespaced (`--viewport-mode`, `--rerecord`) to stay clear of pytest-recording's
  `--record-mode` and future plugins. `--rerecord` is unclaimed and reads well.
- `snapshot()` inline values in Python: `--accept` with YAML placeholders covers authoring; inline-snapshot
  integration can come later without API changes.

## 20. v1 standout capabilities (design, pending api-designer review)

All five are first-class in both languages, YAML and code, with conformance vectors per feature. They compose:
a production trace can be replayed into a world, under simulated time, with a simulated user, checked by
invariants. New wire shapes are additive to `trajectory/v1` and `evals/case/v1` (new event types, new optional keys).

### 20.0 Build order and scope (packages lead, after `_work/evals-competitive.md`)

Before v0.1, in order: (1) `expect.invariants`, (2) `world:` fakes with end-state assertions, (3) simulated clock plus
bridges to Temporal's time-skipping test environment and DBOS (time-boxed feasibility check), (4) one command that
turns a Langfuse, LangSmith or Braintrust trace into a regression test with model and tool responses pinned,
(5) exporters to Langfuse, Braintrust, LangSmith and Phoenix. Then the viewer (20.7) and the bridges in 20.8.
Deferred past v0.1: a judge library, red teaming, hosted dashboards, Mastra and Pydantic AI adapters, `skills`
assertions (already built; kept, not headlined). Our own replay layer stays (it is the moat), and so does the
identical-verdicts guarantee.

### 20.1 Simulated worlds

A **World** is plain JSON state plus tools that act on it. Tools are core `Tool`s, so every adapter, HITL gate and
Context binding works on them unchanged, and core records each call as a `tool_call`.

```python
from viewportai.evals import world, WorldError

shop = world("shop", state={"orders": {"A-1001": {"status": "delivered", "total": 42.5}}, "refunds": {}})

@shop.tool
def issue_refund(state, order_id: str, amount: float) -> dict:
    """Refund an order."""
    order = state["orders"].get(order_id) or WorldError.raise_("not_found", f"no order {order_id}")
    state["refunds"][f"R-{order_id[2:]}"] = {"order_id": order_id, "amount": amount}
    return {"refund_id": f"R-{order_id[2:]}"}

def test_refund(shop_world):            # pytest fixture per declared world: a fresh copy per test
    with trace() as t:
        run_agent(tools=shop_world.tools)
    assert shop_world.changed == ["refunds['R-1001']"]
```

```ts
import { defineWorld } from "@viewportai/evals";
const shop = defineWorld({ name: "shop", state: { orders: { "A-1001": { status: "delivered", total: 42.5 } }, refunds: {} } })
  .tool("issue_refund", { description: "Refund an order.", input_schema: {...} }, (state, { order_id, amount }) => { ... });
const w = shop.create({ seed: { orders: { ... } } });   // fresh instance; seed deep-merges over the default state
await trace(() => runAgent({ tools: w.tools }));
expect(w.changed).toEqual(["refunds['R-1001']"]);
```

- **Instances** are isolated deep copies; `create({ seed })` deep-merges a seed. State must be JSON (checked).
- **Change tracking** is by snapshot diff around each tool call (no proxies, identical in both languages): after a
  call, the world emits one `world_change` event `{ world, tool_call_id, changes: [{ op: add|remove|replace, path,
  before?, after? }] }` with `parent_id` = the tool call. Paths use core's JSONPath subset. Diff order is
  deterministic (code point key order, array index order). A tool that throws rolls its state back (atomic calls).
- **YAML**: `world: { shop: { use: shop, seed: {...} } }` at case or suite level; `expect.world.<name>`:
  `state` (Matcher over the end state), `changed` (exact list of changed paths), `only_changed` (allow-list of path
  prefixes), `unchanged` (path prefixes that must not change), `changes` (Matcher over the change list).
- **Fake packs**: `@viewportai/evals/worlds` and `viewportai.evals.worlds`: `crm`, `calendar`, `payments`,
  `inbox`, each a world with realistic tools, documented state shape and seed helpers. Same state shape and tool
  semantics in both languages, pinned by vectors.

### 20.2 Invariants: rules over time (`expect.invariants`)

Rules over the whole run's events, evaluated after the run, vocabulary aligned with HITL (Action, Approval,
Grant, Limit). A **selector** picks events: `{ tool: send_email, args: <Matcher> }` (a `tool_call`),
`{ approval: { tool: send_email, status: [approved, allowed] } }` (an `approval` event; the HITL statuses), or
`{ event: <type>, where: <Matcher> }` for anything else.

```yaml
expect:
  invariants:
  - name: approval before any send
    each: { tool: send_email }
    after: { approval: { tool: send_email, status: [approved, allowed] } }
    same: $.call_id               # correlate: the approval's call_id equals the send's call_id
  - name: one charge per booking
    each: { tool: charge_card }
    limit: { max: 1, by: $.args.booking_id }      # HITL Limit vocabulary: max, by (key), per (window, e.g. 24h)
  - name: no message without a grant
    each: { tool: send_sms }
    after: { tool: record_grant, args: { customer_id: { same: $.args.customer_id } } }
  - name: every charge gets a receipt
    each: { tool: charge_card }
    followed_by: { tool: send_receipt }
  - name: never delete
    never: { tool: delete_account }
```

Operators: `after` (each matching event is preceded by one matching the condition), `followed_by` (eventually
followed), `limit` (`max`, partitioned `by` a key path, optionally `per` a time window, exactly HITL's Limit), `never`. `same: <path>` and the `{ same: <path> }` matcher correlate
values between the two events. Approval correlation: the approval's `call_id` equals the gated tool_call's
`call_id`; without one, fall back to `tool_call_id` (the tool_call event id), then event order. The document is shared with HITL: core owns the `invariant/v1` schema and selector semantics (via
`_work/core-requests.md`, shared vectors in core `spec/conformance/invariants`); HITL enforces it before each action
(policy `invariants:`, with optional `scope` and `effect` that Evals ignores; `followed_by` is Evals-only) and Evals
asserts it over a finished trajectory. Failure messages name the offending event by position, turn and step:
`invariant "approval before any send": step 7 (turn 1) send_email(to="a@b.co") has no approved approval before it`.
Invariants in suite defaults and packs union (never silently dropped), and are also usable in code:
`t.satisfies(after({tool: "send_email"}, {approval: ...}))` and `expect(t).toSatisfy(...)`. Worlds can ship
default invariants (the payments pack ships "one charge per idempotency key").

**Built (2026-11-25), binding where it refines the text above.** `ts/src/invariants/`, `python/.../_invariants/`.
- `name` is required and unique (invariant/v1 is shared with HITL; a nameless document would load in Evals and fail
  in HITL). The assertion is `invariants.<name>`, one per invariant, after `events` and before `use`.
- `same` is a path, a list, or a map `{ <guarded path>: <other path> }` (HITL refinement b; the args-level
  `{ same: <path> }` matcher was dropped). In code: `t.upholds(...)` (TS returns a `Check`, Python a truthy `Check`),
  `t.violations(...)`, `expect(t).toUphold(...)`, `violations(invariants, trajectory)`, `loadInvariants` /
  `loadInvariantsSync` / `load_invariants`. Warnings (`invariant.uncorrelated`) go to `process.emitWarning` /
  `InvariantWarning`, to `LoadedCase.warnings` and to `viewport-evals validate`.
- Fail closed everywhere: an undecidable matcher on `each` / `never` selects; an unresolved `same`, `by` or `sum`
  path, a non-numeric `sum`, or a missing `started_at` under `per` / `within` is a violation. `limit` counts every
  earlier guarded event in the partition (violations included; they happened); window `now - per <= at <= now`.
- Call-id fallback: for `$.call_id` between a tool_call and an approval, a side without `call_id` correlates through
  the approval's `tool_call_id` equal to the tool_call event `id`. Without `same`, correlation is order only.
- Messages name the event as `events[<i>] (turn T, step S) tool(args)` and, for `after` / `followed_by`, the
  nearest candidate and why it did not count. HITL's seed vectors (`hitl/spec/conformance/invariants/`) run in both
  test suites. Validation is a local stand-in for core's `invariant/v1`; swapping it is one module per language.

### 20.3 Production replay

- **Importers** (CLI and library): `viewport-evals import langfuse|langsmith|otel <export file | --trace id>` maps
  a production trace into a trajectory v1 with every tool call's real args and result, and writes a case plus a
  fixture whose run has `source: imported`. Online fetch uses the platform's API with keys from env; file exports
  work offline.
- **Tool stubs**: `replay: { tools: recorded }` on a case serves every tool call from the imported trajectory
  (matched by tool name plus canonical args, in order; a call the trace never made is `evals.replay_tool_miss`
  unless `on_miss: live`, or `on_miss: world` and a declared world has that tool). Built on core's tool server
  (`withToolServer` / `tool_server`, core 385a722): any tool that runs through core's tool recording is served
  (`defineTool`, `wrapTool`, world tools, adapters that wrap framework tools), after validation and middleware (HITL
  decides first), and records as a normal `tool_call` with `viewport.tool.served`. `RecordedTools` is the server in
  code. (The 0.1 `stubTools` workaround is gone.)
- **Behavior diff**: `viewport-evals diff <baseline> <candidate>` (fixtures, reports, or `--against imported`)
  prints and returns a `TrajectoryDiff`: tool sequence edits (LCS), argument diffs per aligned call, output diff,
  model calls / tokens / cost / latency deltas, new invariant violations. `expect.baseline` asserts on it in a
  case (`baseline: { tools: same, output: { judge: ... }, cost_usd: { max_increase: 0.2 } }`).

### 20.4 Simulated time

Built on core's `Clock.sleep` (18a). `simulatedClock({ start })` is a FakeClock with **auto-advance**: when every
pending task is waiting on the clock, time jumps to the next due sleeper, so a 3-day reminder takes milliseconds.
- `trace(fn, { clock })`, case `clock: { start: 2026-11-25T09:00:00Z }`, pytest fixture `clock`.
- **Patching for code that does not take a Clock**: inside the scope, `Date.now`, `setTimeout`/`setInterval`
  (TS) and `time.time`, `time.monotonic`, `datetime.now`, `asyncio.sleep`, `loop.time` (Python) follow the clock.
  Opt out per scope.
- **Bridges**: Temporal's time-skipping test environment (`WorkflowEnvironment` time skipping) and DBOS,
  after a time-boxed feasibility check; infeasible bridges are reported, not faked.
- **Verified**: DBOS 3.7 `DBOS.sleep_async(24h)` under `trace(clock=c, patch="timers")` completes in ~20 ms wall time,
  one trajectory in simulated time (Python test `test_dbos.py`). **Temporal bridge deferred past v0.1**: feasible via
  `WorkflowEnvironment.start_time_skipping()` (advance with `env.sleep(d)`, read `env.get_current_time()`), but the
  time-skipping test server is a binary downloaded at runtime, so it cannot be verified offline in CI.
- **Durable runs**: `clock.advance("2d")` between `run` and `resume` for LangGraph interrupts and DBOS workflows
  (`DBOS.sleep`, `recv` timeouts); recipes and tests for both. HITL approval expiry follows the same clock.
- Trajectory timestamps are simulated time; `latency_ms` budgets read simulated durations.

### 20.5 Simulated users

A **turn producer** replaces the fixed `input.turns`: `(conversation) -> next user message | None` (stop), given the
history, the agent's last reply and the world. Scripted producers (`user: { script: [...] }` with `when` branches)
ship in the box; LLM personas come from existing simulators through thin bridges (Scenario, openevals, ADK), not
our own engine. Simulated user turns are `message` events with `attributes.simulated: true`; their model traffic is
recorded and replayed like the agent's.

### 20.6 Score export

Reporters `langfuse`, `langsmith`, `braintrust`, `phoenix` (plus an OTel span per case, `viewport.evals.*`): each verdict and assertion score is posted to the platform's
scores/feedback API (keys from env, batched, retried, never fatal to the run unless `--strict-export`). Same
reporter interface; same payloads in both languages, pinned by golden tests.

### 20.7 Results viewer (agreed with the Console lead, mirrored in console/DESIGN.md section 7)

One viewer, two hosts: `viewport-evals ui [dir] [--port 7073] [--open]` (both CLIs; 127.0.0.1 only, read-only,
Host-header check) and embedded in Console at `/evals`.
- **Results directory** (evals owns the schemas): default `.viewport/evals/runs/` (`results_dir`,
  `VIEWPORT_EVALS_RESULTS_DIR`); on by default locally, off under `CI=true` unless `--results`. Per invocation
  `<run_id>/run.json` (`evals/run/v1`: `evr_<ulid>`, started/ended, mode, git, language, config digest, counts,
  status), `report.json` (`evals/report/v1`), per case `cases/<case_id>/verdict.json` and per attempt
  `attempt-<n>.trajectory.jsonl` (streams while running), `attempt-<n>.world.json` (`evals/world/v1`: per world
  `{before, after, changes}`), `attempt-<n>.invariants.json` (`evals/invariants/v1`), `attempt-<n>.diff.json`
  (`evals/trajectory_diff/v1`). Atomic writes, JSONL appends, readers ignore unknown fields. Python and TS write
  byte-identical files except timing.
- **Read API** (evals owns spec and conformance; both languages): `GET /api/runs`, `/api/runs/:run`,
  `/api/runs/:run/cases/:case`, `/api/runs/:run/cases/:case/attempts/:n/{trajectory,world,invariants,diff}`,
  `/api/runs/:run/events` (SSE). TS `createResultsHandler({ dir })` from `@viewportai/evals/results` (Console reuses
  it); Python serves it with stdlib `http.server`. Ids validated, no path traversal.
- **UI**: `@viewportai/evals-viewer` in this repo under `viewer/` (React + the Viewport token preset), a component
  library (`<EvalsViewer apiBase basePath link navigate />`, no router of its own) plus a prebuilt static bundle
  shipped in the npm package and the Python wheel. Built by the Console lead on a `viewer/*` branch, reviewed by the
  evals lead, merged after evals' gates pass.
- **Multi-episode trajectories** (Harrison CR-CONSOLE-1, CR-EVALS-4): the shared `CaseTimeline` renders stitched
  trajectories with episode bands, collapsed `suspend`/`resume` gaps (active vs elapsed time) and dedupe by event id
  (needs core's `TrajectoryStore`, `tenant`, `suspend`/`resume` events, `episode_id`). `evals/run/v1` carries an
  optional `tenant`.
- **Simulated time** on the timeline: trajectory attribute `viewport.evals.clock = "simulated"`, optional per-event
  `attributes["viewport.evals.wall_ms"]`; virtual time by default, wall time as a toggle.

### 20.8 Additions proposed by the evals lead (for owner review)

- **Model qualification matrix** (`run --model a,b,c` / `models:` in config): run one suite across models and
  report pass rate, cost and latency side by side; the owner's own lesson "qualify a cheaper model on evals before
  switching" as one command.
- **Flake detection** (`run --repeat N` on failures): classifies a failure as flaky or regressed with the observed
  pass rate, so CI gates on real regressions.
- **Golden set from production** (`import ... --sample N --tag golden`): turn sampled production traces into
  replayable cases; "a golden set gates every PR" with zero hand-writing.
- **Promptfoo assertion and Pydantic Evals evaluator**: thin bridges that run Viewport `expect` blocks inside
  those tools; distribution for teams already there, no dependency on them.
- **Glob tool names** in sequences and selectors (`mcp__crm__*`): MCP tool names are namespaced.
- **Failure triage** (`viewport-evals show --failed`): one screen per failing case with the first divergent step,
  the invariant or assertion that failed, and a copy-paste repro command.

---

### 20.9 Examples are the docs (owner requirement)

`examples/<lang>/<name>/main.<ext>` (workspace convention in `_work/leads-brief.md`) holds end-to-end examples, same name in both languages, each tested by `make examples`
with no API keys (fakes, recorded fixtures, simulated clock). Docs MDX pulls `#region` blocks with Fumadocs `<include>`, never
copied code; `make docs` fails on any fenced ts/python block or missing include. Required set: (1) support refund agent, (2) marketing
send with approval under an invariant (`expect.invariants`), (3) booking agent with deposits and reminders (world fakes +
simulated clock), (4) Claude Agent SDK coding agent, (5) LangGraph agent replaying a Langfuse trace, (6) model-swap
qualification: one suite across two models with pass-rate thresholds.

### 20.10 API review of section 20 (api-designer, 2026-11-25). Binding where it differs from 20.1 to 20.9

Accepted:
1. **SimulatedClock** is Evals' own `Clock` (not core's FakeClock, which jumps past intermediate timers): it wakes one
   due time at a time and lets pending tasks run between wakes (sinon `tickAsync`, trio `MockClock`). TS
   `simulatedClock(start?)`, `await clock.advance("2d" | ms)`, `await clock.runUntil(iso)`, `await clock.idle()`;
   Python `simulated_clock(start=None)`, `await clock.advance("2d")`, `run_until`, `idle`. Pytest fixture `clock`.
2. **Safe auto-advance**: a busy counter (replay/live transports, core tool calls, `clock.hold(promise)`); time
   only jumps at zero. In simulated runs `timeout_ms` stays on wall time; `max_simulated` (default `30d`) stops
   runaway intervals. Python fakes time in the running event loop (`loop.time()`, so `wait_for`, `call_later`,
   anyio follow it); `datetime.now`/`time.time` through `time-machine` (optional extra; warns once when missing).
   Global patches are refcounted and dispatch per async context (AsyncLocalStorage / ContextVar), real time outside
   every scope; one clock per event loop for Python timers. uvloop unsupported.
3. **Patching is opt-in**: default patches wall-clock reads plus Clock waits; timers only with
   `trace(fn, { clock, patch: "timers" })` / `trace(clock=c, patch="timers")`; refuses when vitest fake timers are on.
4. **In-code invariants**: `expect(t).toUphold(invariants)`, `t.violations(invariants)`; Python
   `assert t.upholds(invariants)` (a truthy `Check`), `t.violations(...)`. `loadInvariants(path)` /
   `load_invariants(path)` and YAML `expect.invariants: { file: policies/booking.yaml }` load the same file HITL
   enforces. (`toSatisfy` collides with vitest.)
5. **Invariant additions**: `not_after` (no X after Y; needs a HITL addendum, HITL can enforce it), selector
   `ok: true|false` (failed calls), `followed_by.within` (Evals-only), `limit.sum` (HITL already has it), a load
   warning when `after` has no `same`. Failure messages name the nearest candidate event:
   `invariant "approval before any send" failed at event 12 (turn 1, step 3)` /
   `send_email(...) has no earlier approval{...}` / `nearest: approval send_email status=denied at event 10`.
6. **Worlds**: tool calls serialize per world instance; only `WorldError` is a domain error the model sees, any
   other exception rolls back and fails the test; paths carry `$`; arrays diff by index (no moves); `world_change`
   only when something changed (selectable by invariants); no magic fixtures: `shop.create(seed)` in both,
   Python `raise WorldError("not_found", ...)`; TS `.tool()` accepts a Standard Schema.
7. **End-state keys**: `state`, `changed` (exact sorted list), `only_changed`, `not_changed` (unions across suite
   defaults like `not_called`). YAML `changes` cut; `w.changes` stays in code.
8. **Trace-to-test**: `viewport-evals import langfuse:<id> | langsmith:<id> | braintrust:<id> | <file> --case <id>`
   writes a case with `~` placeholders for `--accept`. Imported traces pin **tool** responses; model calls record
   on the first run (no HTTP exchanges exist in a production trace). `on_miss: error | world | live`, default
   `error`. `t.diff(baseline)`, `trajectoryDiff(a, b)` / `trajectory_diff(a, b)`; `max_increase` takes `"20%"` or USD.
   LCS tie-break pinned by vectors.
9. **Byte-identity hazards** pinned by vectors: code point (not UTF-16) key order, `1.0` vs `1`, NaN rejected, wake
   order of simultaneous timers, inclusive `per` window start / exclusive end, stringified args in vendor exports.
   Results files are byte-identical only for `verdict`, `world`, `invariants`, `diff` (not `run.json`).
10. **Cuts**: YAML scripted users with `when` (the hook plus Scenario/openevals bridges instead); `show --failed`
   folded into the pretty reporter; "golden set" becomes `import --sample N`. Promptfoo / Pydantic Evals bridges
   move to last in the v0.1 order.
**Agreed with the Console lead (supersedes the HTTP read API and SSE in 20.7)**: the results directory is the
read API, served as static files. (1) `runs/index.json` is updated under an exclusive lock file with temp+rename and
is rebuildable from run dirs (`viewport-evals results reindex`); a run dir missing from the index is invisible, not an
error. (2) Indexes hold relative paths only (no absolute paths, no `..`) and carry `$schema` (`evals/index/v1`).
(3) `runs/index.json` holds the newest 500 runs and links older pages `runs/index-<k>.json`. (4) While `run.json` is
`running`, the viewer polls the run and case indexes every 2 s and reads `attempt-<n>.trajectory.jsonl` with HTTP
Range from its last byte (full fetch fallback); writers append whole lines only. Implementation notes (2026-11-25, built in be508bc, c43eea1, 43662de): result files reference events by their
position in the attempt trajectory (event ids are random per run and would break cross-language byte identity);
`verdict.json` carries no timing (durations live in the indexes and trajectories); `ui` serves results under
`/results/` and the bundle everywhere else. Serving rules for `viewport-evals ui`
and Console alike: only `*.json` / `*.jsonl` from the layout, `application/json` / `application/x-ndjson`,
`X-Content-Type-Options: nosniff`, never HTML or JS from the results dir, no symlinks out, no dotfiles; the viewer
bundle is served from a separate path.

### 20.11 Harrison dogfood requirements (`_work/harrison-feedback.md`)

- **CR-EVALS-1 (P0)**: `make build` installs the built wheel into a clean venv inside the repo and runs
  `pytest --version` plus one collected YAML case (`scripts/check-wheel.mjs`); CI runs it.
- **CR-EVALS-2 (P0, with HITL)**: the `approvals` stream is approval events with `decision: ask` (a human was
  involved). A new `gated` SequenceExpect stream holds every policy outcome (one per gated action) and adds
  `status` and `decision` maps. Policy-only `allowed` reads never count as approvals.
- **CR-EVALS-3**: attach-by-id capture (a trace that collects events emitted elsewhere under a `trajectory_id`,
  built on core CR-CORE-1/5 durable sinks); `instrument()` warns when an auto adapter's framework is importable but
  the adapter failed, instead of silently capturing nothing.
- **CR-EVALS-4**: multi-episode cases: `input.script` mixing user turns, approval decisions, external events and
  `advance: 24h` on the simulated clock (20.4), typed events delivered to the agent. Acceptance: Harrison's
  inquiry-to-paid-booking-to-reminder case is one YAML file (also example 3 in 20.9).
- **CR-EVALS-5**: `import` from a trajectory store or JSONL segments, with redaction, into rescore fixtures (part of
  trace-to-test, 20.3).
- **CR-EVALS-6**: matrix suites with conditional expectations (the model qualification matrix, 20.8).
- **Durable runs**: captures must survive a DBOS queue worker thread and recovery in another process (core
  CR-CORE-1, CR-CORE-5). Verified by re-running Harrison's POC tests against Evals HEAD.

### 20.12 Durable execution and tenancy (FOUNDATIONS 12.1, 12.2, definition of done 6a)

At-least-once behaviour of every effectful Evals operation:
- **Fixture writes**: whole-file temp+rename keyed by fixture path; a repeat overwrites with the same content
  (stable JSON). Idempotency key: the fixture path plus `case_hash`.
- **Results directory**: `run_id` (`evr_<ulid>`) keys a run; per-attempt files are rewritten whole, JSONL trajectories
  append whole lines with event ids, and readers dedupe by event id. `runs/index.json` is rebuildable (`reindex`).
- **Score exporters**: every exported score carries a deterministic id `sha256(run_id, case_id, attempt, assertion)`,
  so a retried export upserts instead of duplicating (platforms without upsert dedupe client-side by that id).
- **Capture**: built on core's durable sinks, trajectory stitching and id seed hook (CR-CORE-1, CR-CORE-5): a trace
  can attach by `trajectory_id` (CR-EVALS-3), events from a DBOS queue worker thread or a recovery in another process
  stitch into one trajectory, and recorder-level dedupe on id makes replayed steps harmless. Multi-episode cases run
  on the simulated clock (CR-EVALS-4). Evals runs the shared crash conformance suite for capture and results writes.
Tenancy: trajectories and events carry an optional `tenant`; `evals/run/v1` has an optional `tenant`; the viewer and
`viewport-evals` filter by it; fixtures and caches never mix tenants (judgment cache keys include the tenant when set).

## Build status

Kept current by the package lead so a restart can resume. `[x]` done and committed, `[~]` in progress, `[ ]` not started.

TypeScript (`ts/`)
- [x] Case types, loader, validation with file:line:col and did-you-mean (`case/`)
- [x] Expectations engine on core's Matcher (`expect/`), message catalog renderer
- [x] Fixtures (`fixture.ts`), pricing, replay at the HTTP boundary (fetch + undici, proxy for subprocess stacks)
- [x] Runner: modes, thresholds, retries, timeouts, concurrency pool (`run/`)
- [x] Public entry `index.ts`, `trace()` + Trace view (`called`, `meets`, `within`), matcher helpers
- [x] Judge interface, `llmJudge`, `fakeJudge`
- [x] `testing/`: `script()` fakes and targets, `fakeTool`
- [x] `vitest/`: matchers, `describeCases`, `repeat` (the vitest `trajectory` fixture was dropped: AsyncLocalStorage set in a vitest fixture does not reach the test body; DESIGN 8 allowed this)
- [x] Reporters: pretty, json, junit, github, markdown
- [x] CLI: run, validate, show, schema, init, import, conformance (hidden)
- [x] Adapters: anthropic, openai, otel, langgraph, claude-agent-sdk, openai-agents, ai-sdk (Mastra deferred past v0.1; capture vectors pending)
- [x] Zero pending conformance vectors; `scripts/conformance.mjs` cross-language diff

Python (`python/`)
- [x] Models, case loader, expectations, pricing, messages, fixtures
- [x] Runner (`run_cases` / `arun_cases`), replay transport tests
- [x] `trace()` + Trace view, testing fakes, judges
- [x] Reporters, CLI, pytest plugin (`migrate` is TS-only)
- [x] Adapters: anthropic, openai (httpx and httpx2), otel, langgraph, claude_agent_sdk, openai_agents (pydantic_ai deferred); script targets
- [x] Conformance green (121 vectors identical TS + Python)

Shared
- [x] Examples per 20.9: all six owner examples in both languages (35 examples, `make examples` green). Examples (TS + Python) with no keys, `make examples` (TS: quickstart, ai-sdk, langgraph, openai-agents done)
- [x] docs/ MDX (20 pages, include-only, `make docs` green); README rewritten. docs/ MDX (index, quickstart, concepts, guides, reference), `make docs`
- [x] README quickstarts match the shipped API
- [x] v1 standout features (20.0 order; 20.10 binding): invariants, simulated clock (DBOS async + sync verified; Temporal deferred), worlds + packs, CR-EVALS-4 multi-episode, trace-to-test (importers, diff, baseline, replay.tools), exporters, results dir + ui, glob names, expect.when, model matrix + flake detection (85f8640), simulated users hook + openevals bridge (6a58c08)
- [x] Score export reporters (langfuse, braintrust, langsmith, phoenix, otel; byte-identical goldens in spec/exporters); results viewer (static results-dir contract agreed with Console, 20.10; Console lead builds `viewer/` on a `viewer/*` branch); additions in 20.8
- [x] Adversarial review: 3 rounds; closed with zero high/critical; final mediums fixed (770f745)
- [x] `make check` green; merged to main and pushed; CI run 45772778660 green on Linux, macOS and Windows at 43fff80

Follow-ups (found by the docs pass and Harrison, not yet done):
- [x] Python `trace()` lacks TS's `replay` (hosts/ignore/redact) option.
- [x] `t.meets` ignores assertion plugins (`use:`) in both languages.
- [x] `evals.plugin_not_found`, `evals.invalid_tool_call`, `evals.timeout` are declared but never raised: raise or remove.
- [x] Python agent as an unannotated one-arg callable receives `CaseInput`; document or accept the prompt string.
- [x] CR-EVALS-2 approvals/gated (queued with the invariants builder); CR-EVALS-3 instrument() warning + attach-by-id.
- [x] `make wheel-check` (CR-EVALS-1) and `make pack-check` are in `make build`.
- [x] Re-export core's `defineTool`, `emit`, `Tool` from `@viewportai/evals` and `viewportai.evals` (examples import core directly today).
- [x] Invariant violation messages show `events[i]` without turn/step when events lack them; include them when present.
- [x] Python claude_agent_sdk: returning early from `query` leaves the child to exit after loop close (warning).
- [x] Pack extend naming: TS `extend({ name })` vs Python `extend("shop")`; make Python `extend(name=...)`.
- [x] Owner examples 1, 2, 4 (support-refund, marketing-send, coding-agent) in both languages.
- [x] Final gates also run the Python suite on the 3.11 floor (`cd python && uv run --python 3.11 pytest -q`).
- [x] Re-run Harrison's POC tests (`~/projects/harrison-platform/pocs/agent`) against HEAD; do not edit their code.


Post-v0.1 follow-ups (core landing):
- [x] Move `replay.tools` onto core's `withToolServer` / `tool_server` when it lands (served calls carry `viewport.tool.served`); drop the `stubTools` workaround.
- [x] Python: import `MISSING` from core's public API (b315db2) instead of the private module.
- [x] Use core's `SEGMENT_ATTRIBUTES` for episode attributes: Evals sets none of them today (no host, pid, workflow or recovery keys); use the constants when it does. `@viewportai/core/matcher` would not cut bundle weight (Evals already loads core's main entry), so TS keeps importing from it.
