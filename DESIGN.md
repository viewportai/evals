# Viewport Evals: design

This is the design record for Viewport Evals v0.1: what it is, the contracts it publishes, and the decisions behind
them, each with its reason. Section numbers are stable; code comments cite them as `DESIGN <n>`. User-facing
documentation lives in [docs/](docs); the README has the quick tour.

Evals is built on Viewport Core (`@viewportai/core`, `viewport-core`), which owns the trajectory format, the Matcher
engine, ranges and budgets, errors, the YAML loader, ids, the clock, `Tool` and `ToolMiddleware`, and the ambient
event sink behind `trace()`. Evals owns everything about testing on top of those.

---

## 0. Positioning

**Tests for agents that act.** Record the model calls, fake the world, fast-forward the clock, and assert what the
agent did to it, offline, in pytest and vitest, in front of every merge. Evals sits next to observability platforms
(Langfuse, Braintrust, LangSmith, Phoenix): production traces come in as tests, scores go out.

A complete eval framework: trajectory assertions, output checks including LLM judges, token, cost and latency
budgets, record and replay at the HTTP boundary, pass-rate thresholds, CI gates, framework adapters, score export and
a self-hostable results viewer, with identical semantics in Python and TypeScript proven by conformance vectors.

What sets it apart is that it tests agents that take real actions (section 20):

1. **Simulated worlds**: stateful fakes whose tools act on state, with assertions on what changed.
2. **Invariants**: rules over a whole run ("approval before any send", "one charge per booking") that point at the
   offending step, in the same `invariant/v1` format Viewport HITL enforces at runtime.
3. **Production replay**: turn a Langfuse, LangSmith or Braintrust trace into a test, serve its real tool responses
   to a new agent version, and diff the behavior.
4. **Simulated time**: reminders, waits, timeouts and durable workflows run in milliseconds.
5. **Simulated users**: a turn producer for multi-turn conversations, with bridges to existing simulators.

## 1. What it is

Evals checks what an agent **did**, not only what it said: which tools it called, in what order, with which
arguments, how many model round trips it took, what it cost, whether it asked for approval, what it changed, and
whether the final answer holds up. Tests are written in code (`trace()` plus plain `assert` or `expect`) or as YAML
cases. The first run records the model traffic; every run after, and every CI run, replays it. Agent code runs for
real and the model does not, so tests are offline, keyless, deterministic and fast.

## 2. Quickstart

See the [README](README.md) and [docs/quickstart.mdx](docs/quickstart.mdx). Both pull their code from
`examples/*/quickstart`, which `make examples` runs with no keys.

---

## 3. Concepts

| Concept | Meaning |
|---|---|
| **Trajectory** | What happened (core `trajectory/v1`). The only input assertions read |
| **Trace** | A trajectory being collected by a `trace()` scope, with query helpers (`called`, `tool_names`, `usage`, `within`) |
| **Case** | Input plus `expect`, in YAML or inline. Strict schema `evals/case/v1` |
| **Expect** | The expectations block. One shape in YAML, inline objects, `t.meets(...)` and `toMeet(...)` |
| **Agent** | A callable registered for YAML cases: the function that runs one case. Capture happens around it |
| **Fixture** | Everything recorded for one test or case: model exchanges for replay and trajectories for rescore |
| **Mode** | `auto`, `replay`, `record`, `rescore`, `live` (section 5) |
| **Verdict** | The result of one case or test (`evals/verdict/v1`); a **Report** is one invocation (`evals/report/v1`) |
| **Adapter** | Per-stack capture (section 9) plus a scripted model fake (section 12) |
| **Judge** | A named grader for `judge` matchers; its verdicts are cached in the fixture |

**One evaluation engine per language.** The pytest plugin, both CLIs, `describeCases`, the vitest matchers,
`t.meets()` and `t.called()` all call `evaluate(expect, trajectory, ctx)`. `t.called("x", order_id="A")` is sugar for
`{tools: {calls: [{tool_name: x, args: {order_id: A}}]}}`, so code and YAML cannot drift.

**Capture is ambient, evaluation is pure.** Adapters emit events into core's ambient sink and `trace()` collects them.
`evaluate` is a pure function of the expectations, the trajectory, the price table and the judgment cache: no IO, no
clock, no globals. That is what makes byte-identical verdicts across languages possible.

---

## 4. Case spec v1 (`evals/case/v1`)

A hand-written JSON Schema (`spec/schemas/evals/case/v1.json`) is the published contract; TypeScript types and
Python models are generated from it. Authored documents are strict: an unknown key is a `SpecError` with file, line,
column and a did-you-mean (`called` vs `calls`). `viewport-evals schema --project` merges the case schema with the
project's plugin option schemas and agent names, so editors autocomplete `use:` entries.

### 4.1 Top level and suites

```yaml
id: refund-happy-path      # defaults to the file stem in a single-case file
description: Damaged item under the limit is refunded in one pass.
tags: [golden, refunds]    # pytest markers and --tag
agent: support             # optional when one agent is registered
input: ...                 # 4.2
runs: 5                    # repetitions in live and record
pass_threshold: 0.8        # fraction of runs that must pass; or min_passes: 4
retries: 2                 # re-run a crashed run, never a failed assertion
timeout_ms: 30000
expect: ...                # 4.3
```

Also `skip`, `xfail` (an unexpected pass is reported), `parallel_runs`, `allow_empty` and `fixture`. A suite file is
`{ defaults?, cases: [...] }`. Merge rules: tags union; scalars case-wins; `expect` merges one level deep per group,
case wins per key, **except negative lists (`not_called`, `approvals.not_called`, world `not_changed`) and
invariants, which union**, so a suite-level guard is never silently dropped by a case.

### 4.2 Input

A string (one prompt) or an object with either `prompt` or `turns`, optional prior `messages` and free-form
`context`; `script` mixes user turns, approvals, external events and clock advances (section 20.4). The agent
receives `CaseInput { prompt, history, context, session, case_id, turn, model }`. A `str -> str` callable receives the
prompt instead. TypeScript adds an `AbortSignal`; Python cancels the task.

### 4.3 Expect

Every key produces named assertion results (`tools.exactly`, `budget.cost_usd`, `invariants.<name>`); names are
stable API. Each result is `{ name, passed, message, expected?, actual?, score?, note? }`. `score` is reported, never gated;
`note` flags a pass worth a second look (an invariant whose `each` matched nothing) and never fails.

- **Two count types.** A *Range* is a count (a number means exactly N; `{min, max}` is inclusive): `model_calls`,
  `count`, `counts.*`, `len`. A *Budget* is a limit (a number means at most N): `budget.*`.
- **Sequences.** `tools`, `agents`, `skills`, `handoffs`, `approvals` and `gated` share one vocabulary: `called`,
  `not_called`, `in_order`, `exactly`, `unordered`, `only`, `first`, `last`, `count`, `counts`. Tool names accept
  globs (`mcp__crm__*`).
- **`tools.calls`**: per-call `args`, `result` and `error` matchers, with `which` (any, all, first, last, n) and
  `count`; `no_errors`.
- **`budget`**: `tokens`, `input_tokens`, `output_tokens`, `cost_usd`, `latency_ms`. `input_tokens` includes cache
  reads and writes. An unpriceable model fails `budget.cost_usd` by name, never silently zero.
- **`output`**, **`error`** (`{ type, message }`, each a Matcher), **`approvals`** (human decisions) and **`gated`**
  (every policy outcome), **`agents.within`** (an Expect on a sub-trajectory), **`events`**, **`use`** (plugins),
  **`invariants`** (20.2), **`world`** (20.1), **`baseline`** (20.3) and **`when`** (per-model blocks, 20.8).

Counting rules, pinned by vectors: a tool call counts once whether it succeeded or failed; a call blocked before
execution is an `approval` event, not a `tool_call`; a call the framework rejected before execution is a `tool_call`
with `error.type = "invalid_tool_call"`; provider retries are not model calls; subagent calls count in the parent.

### 4.4 Matchers

Core's Matcher, plus an async `judge` operator. Helpers build the same plain data in both languages: `lte(100)` is
`{"lte": 100}`; also `regex` (RE2), `contains`, `any_of`, `not`, `is`, `jsonpath`, `json_schema`, `len`, `judge`.

### 4.5 Migration from the pre-v1 TypeScript package

`viewport-evals migrate` rewrites pre-v1 cases and fixtures: `calls[].name` becomes `tool_name`, `match`/`nth` become
`which`, `pass_threshold` counts become `min_passes`, `custom` becomes `use`, budgets lose `{max}`, string error
matchers become `{ type, message }`. Regexes that are not valid RE2 are reported, not changed. Migration is
TypeScript only because the pre-v1 format only existed there.

---

## 5. Modes and the runner

| Mode | Agent code | Models | Use |
|---|---|---|---|
| `auto` | runs | replayed when recorded, called and recorded when missing | local default |
| `replay` | runs | only from the fixture; a miss is an error | CI (default under `CI=true`) |
| `record` | runs | real calls; the fixture is rewritten | after an intentional change (`--rerecord`) |
| `rescore` | does not run | none | new expectations on stored or imported trajectories |
| `live` | runs | real calls; nothing written | nightly and deploy gates with `runs` and thresholds |

Per case: skip and xfail handling; load the fixture and check staleness (a hash of input, agent and runs); execute
each run under the replay transport; evaluate; `required = min_passes ?? ceil(pass_threshold * runs)`. A crash becomes
`trajectory.error` plus the events captured so far. An agent that returns a function (a factory registered by
mistake) fails with a message that says so.

**Silent capture is an error.** With trajectory expectations and zero model calls captured, the run is
`evals.nothing_captured` with a diagnosis (for example tracing disabled by an environment variable), never a pass.

Statuses: `pass`, `fail`, `error`, `skip`, `xfail`, `xpass`. Exit codes: 0 all passed, skipped or xfailed; 1 any
fail, error or xpass; 2 usage or spec errors. Cases run in a bounded pool (default 4).

**Python has a native runner** (`run_cases`, `arun_cases`), not a bridge to Node. The pytest plugin collects
the case files under `evals/**/*.yaml` (tags become markers; like every glob load, only files with a case `$schema`
or a top-level `input` or `cases`, and a near miss warns), gives every test its own fixture, and runs `async def` tests
itself when no async plugin is active. Repetition in code: `@pytest.mark.viewport(runs=5, pass_threshold=0.8)` and TypeScript
`repeat({ runs, passThreshold }, fn)`. `--accept` fills `~` placeholders in `expect` from a recording and never
touches a written value.

---

## 6. Fixtures, replay and record (`evals/fixture/v1`)

One fixture per YAML case (`<case dir>/__fixtures__/<id>.fixture.json`) or per test function
(`<test dir>/__fixtures__/<test file stem>/<test name>.fixture.json`), in canonical JSON (sorted keys, ECMAScript
numbers, 2-space indent), so diffs are minimal. A fixture holds, per run, the HTTP exchanges and the trajectory, plus
cached judge verdicts and a staleness hash.

**Replay at the model boundary**, so one mechanism covers every stack that calls a provider in-process:

- **Python**: an `httpx` transport for the scope; `requests`, `aiohttp` and `boto3` are not recorded and are blocked in
  strict replay.
- **Node**: a `fetch` and undici interceptor, `node:http`/`https` through a scope-owned loopback proxy, and
  `net.Socket.connect` as the floor.
- **Subprocess stacks** (the Claude Agent SDK runs a CLI child): a local replay proxy with the provider base URL
  pointed at it in the child's environment.
- **Fail closed**: in `replay`, a connection with no recording is refused at the lowest layer and errors the case
  (`evals.replay_blocked`). A request that matches nothing is `evals.recording_miss`, with a diff against the closest
  recorded request.
- **Matching**: method, host, path and the canonical body minus volatile fields, so tool definitions and messages are
  part of the key. Identical keys replay in recorded order. SSE streams replay chunk by chunk.
- **Redaction**: auth headers are never stored; key and bearer patterns in bodies are masked; a `redact` hook runs
  before write.

Trajectories are portable across languages by construction; cross-language replay of raw exchanges is best effort
(SDKs send different defaults), which is why conformance works on trajectories.

---

## 7. Cross-language conformance

Any case plus any trajectory gives **byte-identical normalized verdict JSON** in Python and TypeScript, including
assertion names, order and messages.

### 7.1 Vectors

`spec/conformance/` holds language-neutral vectors: verdicts (case plus trajectories to expected verdict), load
(valid and invalid case files with expected issues and positions), runner (thresholds, retries, staleness, worlds,
scripts), clock, diff, import, replay, worlds and fixture round trips. There are 407 at the time of writing;
`make conformance` prints the current count.

### 7.2 Messages

Messages are part of the contract: both languages render them from one versioned catalog (`spec/messages/v1.yaml`).
Changing wording is a new catalog version, never an in-place edit. Values inside messages are rendered by section 19.

### 7.3 Harness

Each language's test suite runs every vector against `expected`. `make conformance` also runs both implementations
and diffs their outputs against each other, so a wrong `expected` cannot hide a divergence. Every schema key, error
code and catalog message has at least one passing and one failing vector.

---

## 8. The in-code API

| | Python | TypeScript |
|---|---|---|
| Scope | `with trace() as t:` / `async with trace() as t:` | `const t = await trace(async () => ...)` |
| Tool names, calls | `t.tool_names`, `t.calls("x")` | `t.toolNames`, `t.calls("x")` |
| Called? | `t.called("x", order_id="A")` (truthy `Check`) | `t.called("x", { order_id: "A" })`, `toHaveCalledTool` |
| Full expect | `t.meets({...})`, `await t.ameets({...})` | `await t.meets({...})`, `toMeet` |
| Invariants | `t.upholds(rules)`, `t.violations(rules)` | same, `toUphold` |
| Diff | `t.diff(baseline)` | same |
| Usage | `t.usage.tokens`, `t.usage.cost_usd` | same |

`Check` objects are truthy and their `repr` is the explanation, so `assert t.called(...)` prints why it failed.
`t.usage.cost_usd` raises `evals.unpriced_model` rather than return a wrong number. Vitest matchers
(`toHaveCalledTool`, `toHaveModelCalls`, `toBeWithinBudget`, `toUphold`, `toMeet`, ...) register through
`setupFiles: ["@viewportai/evals/vitest"]`; importing the same entry in a test file brings their types.

---

## 9. Capture adapters

Preference order: framework adapter, then client wrapper, then span ingestion. Every adapter only emits into the
ambient sink and is a no-op outside a `trace()` scope.

| Stack | Python | TypeScript | Mechanism | Activation |
|---|---|---|---|---|
| LangGraph | yes | yes | callback handler through a configure hook | automatic |
| OpenAI Agents SDK | yes | yes | trace processor added next to the user's | automatic |
| Vercel AI SDK | n/a | yes | global telemetry integration (v7) | automatic |
| Claude Agent SDK | yes | yes | merged hooks, wrapped message stream, replay proxy | `query(...)` from the adapter |
| Anthropic SDK | yes | yes | `wrap(client)` | explicit |
| OpenAI SDK (Chat Completions, Responses) | yes | yes | `wrap(client)` | explicit |
| OpenTelemetry | yes | yes | a span processor; OTLP files through `import` | explicit |

"Automatic" means the first `trace()` installs it when the framework is importable and its hook is additive and
safe globally; adapters that would patch a client class or override user configuration are never automatic. If an
importable framework's adapter fails to install, Evals warns instead of silently capturing nothing.

**Dedupe.** A framework adapter and a client wrapper can see the same model call. Model calls carry the provider
response id, and the trace keeps the higher-level event (framework over client over spans). Tool calls dedupe
too: a framework function tool whose body calls a core-recorded tool of the same name (a world tool) is one call.
Two tool calls from different sources match by `call_id`, then by nesting, then by time containment, then by equal
arguments in order; two different call ids never match. The core-recorded event is kept, so its `world_change`
stays attached, and it takes the adapter's agent parent and call id.

Each adapter declares a supported range as an optional peer (npm) or extra (PyPI). Pydantic AI and Mastra adapters
are designed but deferred past v0.1 (section 15).

---

## 10. Extension points

Interfaces plus a registry by name. TypeScript registers in `viewport.config.ts`; Python with decorators or entry
points.

- **Assertion plugins** (`use:`): a function from trajectory and validated options to pass or fail. Options are
  validated at load time, so a bad option is a `SpecError` with a line number; a throwing plugin is a failed
  assertion, never a crashed run.
- **Judges**: `llm_judge(complete=...)` / `llmJudge({ complete })` builds one from any completion function. Evals never
  calls a model on its own. Verdicts are cached in fixtures.
- **Reporters**: `pretty`, `json`, `junit`, `markdown`, `github`, and score exporters (20.6).
- **Pricing**: a dated price table (`spec/pricing/v1.json`, schema `evals/pricing/v1`) read by both languages, with
  config overrides.
- **Stores**: `FixtureStore` and the replay host list are pluggable.

## 11. CLI

Both languages ship `viewport-evals` with the same commands, flags, exit codes and output: `run`, `validate`, `show`,
`schema`, `init`, `import`, `diff`, `ui`, `results reindex`, and `migrate` (TypeScript only, 4.5). Python users
without pytest get the full tool, and in a mixed repo both CLIs agree.

## 12. Testing helpers: scripted model fakes

`@viewportai/evals/testing` and `viewportai.evals.testing`. One neutral script, many targets, named by integration:

```python
model = script(
    tool_call("lookup_order", order_id="A-1001"),
    turn(tool_call("check_stock", sku="X"), tool_call("check_policy", tier="gold")),   # parallel calls
    when(lambda req: "gold" in str(req.messages), reply("Gold members get instant refunds.")),
    reply("Refund R-1001 issued."),
)
agent = Agent(model=model.openai_agents())   # .langgraph() .anthropic() .openai() .claude_agent_sdk()
model.assert_consumed()
```

Usage is estimated deterministically when omitted, so budget tests are stable. Running past the end raises
`evals.script_exhausted` with the unexpected request. Fakes emit their own model calls. Also: `fake_tool`,
`fake_judge`, `FakeClock`, `SequentialIds` and an in-memory `FixtureStore`. Normative semantics:
`spec/testing/usage.md`.

## 13. Package layout

- `ts/`: npm `@viewportai/evals`, ESM, one subpath per adapter plus `vitest`, `testing`, `worlds`, `results`.
  Runtime dependencies: core, `tinyglobby`, `undici`, `jiti` (lazy). Frameworks are optional peers.
- `python/`: PyPI `viewport-evals`, import `viewportai.evals`. Runtime dependencies: core, pydantic, httpx. pytest is
  not a dependency; the plugin is an entry point. Extras per framework.
- `viewer/`: the results viewer (20.7), built into both packages.
- `spec/`: schemas, the message catalog, pricing data and conformance vectors, shared by both languages.

## 14. Parity

Same behavior and verdicts, names idiomatic to each language: `t.tool_names` / `t.toolNames`, decorators and
`pyproject.toml` in Python, `defineConfig` and `viewport.config.ts` in TypeScript, `VIEWPORT_EVALS_MODE` in both.
Single-language pieces are named as such: the Vercel AI SDK adapter and the Promptfoo bridge (TypeScript), the DBOS
bridge and the Pydantic Evals bridge (Python), `migrate` (TypeScript).

## 15. Out of scope for v0.1

- A Temporal time-skipping bridge (feasible, but its test server is a binary fetched at runtime, so CI cannot verify
  it offline), Pydantic AI and Mastra adapters, and a library of ready-made LLM judges.
- Recording `requests`, `aiohttp` or `boto3` model traffic in Python, and gRPC providers.
- Hosted dashboards and trend charts: reports are files, history is your CI.
- Dataset management, synthetic case generation, red teaming, statistical significance across models.

## 16. Storage, concurrency, scale

Evaluation is stateless; state is fixtures and results on disk. Fixture writes are atomic (temp file plus rename)
and per case or test, so parallel workers never contend. The replay transport is scoped per trace (ContextVar,
AsyncLocalStorage), so concurrent tests replay independently. Large runs stream trajectories to JSONL.

---

## 17. Decisions

| Decision | Reason |
|---|---|
| `auto` is the local default; `replay` under `CI=true` | Money is spent only when a recording is missing, and never in CI |
| Replay at the HTTP boundary, plus a proxy for subprocess SDKs | One mechanism covers every stack that calls a provider |
| The old "re-assert stored runs" behavior is `rescore`; `replay` runs code | In-code tests then run offline in CI too |
| Python ships the full CLI on a native runner | Python users should not need Node |
| One evaluation engine; code helpers compile to `expect` | Code and YAML cannot drift |
| Messages from one versioned catalog | Byte-identical output across languages, and wording changes are visible |
| `error` is `{ type, message }`, not a Matcher | A generic Matcher's `type` operator would collide with the error's `type` field |
| Negative lists and invariants union across suite defaults | A suite-level guard can never be dropped by one case |
| RE2 regexes and core's JSONPath subset | Identical semantics in both languages |
| Silent capture is an error | A missing adapter must not read as a passing test |
| The price table is shared data with `as_of` and a source URL | Cost assertions agree across languages and are auditable |
| Invariants use core's `invariant/v1` | One rule file is enforced by HITL at runtime and asserted by Evals in CI |
| Worlds are JSON state plus core `Tool`s | Every adapter and HITL gate works on them unchanged |
| The results directory is the viewer's API, served as static files | Any host can serve it, and any tool can read it |
| Our own replay layer, not a third-party cassette library | It must work identically in two languages and fail closed |

## 18. Every wait goes through the Clock

Core's `Clock` has a required `sleep(ms, signal?)`. Evals routes `timeout_ms` and every other wait through it, so a
simulated clock fires timeouts without real waiting. It is required rather than optional because adding it later
would break user-written clocks.

## 19. Values in messages

Messages render values with core's `formatValue`: compact JSON with object keys sorted by Unicode code point,
numbers printed the ECMAScript way, truncated to 80 code points. That is why a selector written as
`{ tool: request_approval, ok: true }` prints as `{"ok":true,"tool":"request_approval"}`: the order is canonical, not
the author's, and it is identical in both languages. Changing it would change cross-language output and is a catalog
version bump.

---

## 20. Testing agents that act

All five capabilities are first-class in both languages, in YAML and in code, with conformance vectors. They compose:
a production trace can be replayed into a world, under simulated time, with a simulated user, checked by invariants.
New wire shapes are additive to `trajectory/v1` and `evals/case/v1`.

### 20.1 Simulated worlds

A world is plain JSON state plus tools that act on it. World tools are core `Tool`s, so every adapter, HITL gate and
binding works on them unchanged, and core records each call.

```python
shop = world("shop", state={"orders": {"A-1001": {"status": "delivered", "total": 42.5}}, "refunds": {}})

@shop.tool
def issue_refund(state, order_id: str, amount: float) -> dict:
    """Refund an order."""
    ...

w = shop.create(seed)                     # an isolated deep copy; the seed deep-merges
assert w.changed == ["$.refunds['R-1001']"]
```

- Change tracking by snapshot diff around each call (no proxies, identical in both languages): one `world_change`
  event per call that changed something, with JSONPath paths in deterministic order. A tool that throws rolls back.
- Only `WorldError` is a domain error the model sees; any other exception fails the test.
- YAML: `world: { shop: { use: shop, seed: {...} } }`; `expect.world.<name>` with `state`, `changed`, `only_changed`
  and `not_changed`.
- Packs: `crm`, `calendar`, `payments`, `inbox`, with documented state, realistic tools and default invariants (the
  payments pack ships "one charge per idempotency key").

### 20.2 Invariants

Rules over a whole run, in core's `invariant/v1`, the format Viewport HITL enforces before each action.

```yaml
expect:
  invariants:
    - name: approval before any send
      each: { tool: send_campaign }
      after: { approval: { tool: send_campaign, status: [approved] } }
      same: $.call_id
    - name: one send per audience per day
      each: { tool: send_campaign }
      limit: { max: 1, by: $.args.audience, per: 24h }
    - { file: policies/campaigns.yaml }        # the same file HITL reads
```

- Operators: `after`, `not_after`, `followed_by` (with `within`; Evals only), `limit` (`max`, `by`, `per`, `sum`),
  `never`. Selectors pick tool calls (`tool`, `args`, `ok`), approvals or any event type.
- `same` correlates the two events: a path, a list, or a map. Between a tool call and an approval, `$.call_id` falls
  back to the approval's `tool_call_id`. Without `same`, correlation is by order and `validate` warns.
- Fail closed: an unresolved path, a non-numeric `sum` or a missing timestamp under a window is a violation.
- `name` is required and unique; each invariant is one assertion, `invariants.<name>`. Messages name the offending
  event by index (and turn and step when present) and, for `after`, the nearest candidate and why it did not count.
- In code: `t.upholds(...)`, `t.violations(...)`, `expect(t).toUphold(...)`, `load_invariants(path)`.

### 20.3 Production replay

- **Import**: `viewport-evals import langfuse:<id> | langsmith:<id> | braintrust:<id> | <file> --case <id>` maps a
  production trace into a trajectory with every tool call's real arguments and result, and writes a case (with `~`
  placeholders for `--accept`) and a fixture whose run is `source: imported`. File exports work offline.
- **Tool replay**: `replay: { tools: recorded }` serves every tool call from the imported trajectory, matched by name
  and canonical arguments in order, through core's tool server, after validation and middleware (so HITL still
  decides first). A call the trace never made is `evals.replay_tool_miss`, unless `on_miss: world` or `live`.
  Production traces hold no HTTP exchanges, so model calls record on the first run.
- **Behavior diff**: `viewport-evals diff` and `t.diff(baseline)` return a `TrajectoryDiff`: tool sequence edits by
  LCS, argument diffs per aligned call, output diff, and model call, token, cost and latency deltas. `expect.baseline`
  asserts on it (`cost_usd: { max_increase: "20%" }`).

### 20.4 Simulated time

`simulated_clock()` / `simulatedClock()` is a clock whose time moves only when advanced, or automatically when every
pending task is waiting on it, so a three-day reminder takes milliseconds.

- Safe auto-advance: real work (transports, tool calls, `clock.hold(promise)`) holds the clock still; time jumps only
  when nothing is busy. `max_simulated` (default 30 days) stops runaway intervals.
- Patching is opt-in: wall-clock reads plus Clock waits by default; timers only with `patch: "timers"`. Python fakes
  the running event loop's time, so `wait_for` and `call_later` follow it.
- Multi-episode cases: `input.script` mixes user turns, approval decisions, external events and `advance: 24h`.
  A step is input, never evidence: an `approval` step (with `edited_args` for approve with edits) reaches the agent
  as `CaseInput.event` and is never recorded as an `approval` event, so approval expectations and invariants see
  only what the agent or its gate recorded.
- DBOS durable workflows in Python: `DBOS.sleep_async(24h)` completes in milliseconds under a simulated clock.
- Trajectory timestamps are simulated time; `latency_ms` budgets read simulated durations.

### 20.5 Simulated users

A turn producer replaces fixed `turns`: given the conversation so far, it returns the next user message or stops.
LLM personas come from existing simulators through thin bridges (openevals ships), not an engine of our own.
Simulated turns are `message` events marked `simulated`, and their model traffic records and replays like the agent's.

### 20.6 Score export

Reporters `langfuse`, `langsmith`, `braintrust`, `phoenix` and `otel` post each verdict and assertion score to the
platform (keys from the environment, batched, retried, never fatal unless `--strict-export`). Each score has a
deterministic id, so a retried export upserts instead of duplicating. Payloads are identical in both languages and
pinned by golden files in `spec/exporters`.

### 20.7 Results directory and viewer

`viewport-evals ui [dir]` serves the results directory to the viewer on 127.0.0.1 (read-only, Host-header checked).
Viewport Console embeds the same viewer component.

- Layout (default `.viewport/evals/runs/`, on locally, off under CI unless `--results`): per run `run.json` and
  `report.json`; per case `verdict.json`; per attempt `attempt-<n>.trajectory.jsonl` (streams while running),
  `world.json`, `invariants.json` and `diff.json`. Atomic writes, whole-line JSONL appends, readers ignore unknown
  fields.
- The viewer (`viewer/`, React) is a component library plus a prebuilt static app that ships inside the npm package
  and the Python wheel. It shows runs, cases, a timeline per attempt (episode bands for multi-episode runs, virtual or
  wall time for simulated runs), world diffs, invariants, replay diffs and assertions.

### 20.8 Model matrix, flakes, globs, bridges

- **Model matrix**: `run --model a,b` (or `models:` in config) runs one suite across models and reports pass rate,
  cost and latency side by side; `expect.when` gives per-model expectations. Qualify a cheaper model before
  switching.
- **Flake detection**: `run --repeat N` re-runs failures and classifies each as flaky or regressed, so CI gates on
  real regressions.
- **Golden sets**: `import ... --sample N --tag golden` turns sampled production traces into cases.
- **Glob tool names** in sequences and selectors, because MCP tool names are namespaced.

### 20.9 Examples are the docs

Every docs page includes its code from `examples/<lang>/<name>/` and never copies it; `make docs` fails on a copied
block or a missing include, and the README's blocks must equal their example file and real output. `make examples`
runs every example with no keys (37 at the time of writing: 19 TypeScript, 18 Python; single-language ones are
listed in CONTRIBUTING).

### 20.10 API decisions for section 20

1. The simulated clock wakes one due time at a time and lets pending tasks run between wakes, unlike a fake clock
   that jumps past intermediate timers.
2. Auto-advance only at zero busy work; `timeout_ms` stays on wall time in simulated runs.
3. Timer patching is opt-in and refuses to run when vitest fake timers are on.
4. In-code invariants are `upholds` and `toUphold` (`toSatisfy` collides with vitest).
5. Invariant additions over the first draft: `not_after`, selector `ok`, `followed_by.within`, `limit.sum`, and a
   warning when `after` has no `same`.
6. World tool calls serialize per instance; only `WorldError` reaches the model; paths carry `$`; arrays diff by index;
   no magic fixtures (`shop.create(seed)` in both languages).
7. End-state keys are `state`, `changed` (exact sorted list), `only_changed` and `not_changed`; the raw change list
   stays in code (`w.changes`).
8. Imported traces pin tool responses, not model calls; `on_miss` is `error | world | live`; the LCS tie-break is
   pinned by vectors.
9. Byte-identity hazards are pinned by vectors: code point key order, `1.0` vs `1`, NaN rejected, wake order of
   simultaneous timers, window bounds. Result files are byte-identical across languages for `verdict`, `world`,
   `invariants` and `diff`, and reference events by index, because event ids are random per run.
10. The results directory is the read API, served as static files: an index under a lock file, rebuildable with
    `results reindex`; relative paths only; the newest 500 runs per index page; live runs polled every 2 seconds
    with HTTP Range reads of the trajectory. Served files are `*.json` and `*.jsonl` only, with `nosniff`, no
    symlinks out and no dotfiles.

### 20.11 Bridges

A Promptfoo assertion (TypeScript) and a Pydantic Evals evaluator (Python) run Viewport `expect` blocks inside those
tools, for teams already using them. Neither tool is a dependency.

### 20.12 Durable execution and tenancy

Every effectful operation is safe to repeat. Fixture writes are whole-file renames keyed by path, so a repeat writes
the same bytes. Results files are rewritten whole, JSONL appends whole lines with event ids, and readers dedupe by
id. Score exports carry deterministic ids. Capture survives work on other threads and processes through core's
durable sinks: events emitted elsewhere under a trajectory id stitch into one trajectory. Trajectories, runs and the
viewer carry an optional `tenant`; fixtures and caches never mix tenants.
