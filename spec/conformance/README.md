# Viewport Evals conformance vectors

Both implementations (TypeScript in `ts/`, Python in `python/`) must produce **byte-identical normalized output**
for every vector here. `node scripts/conformance.mjs` runs both, diffs each against `expected` and the two against
each other. The TypeScript harness is `ts/src/conformance.ts`; the Python one is `viewportai.evals._conformance`
(`python -m viewportai.evals._conformance <root>` prints the emit lines). Port the harness exactly as specified here.

```
node scripts/conformance.mjs            both languages
node scripts/conformance.mjs --ts-only  TypeScript only
node scripts/conformance.mjs --fill     write missing `expected` from TypeScript, for human review
node scripts/conformance.mjs --refill   rewrite every `expected` (after an intended engine or catalog change)
```

A vector whose `expected` is missing is **pending**; CI fails on pending vectors. `ts/test/conformance-coverage.test.ts`
enforces DESIGN 7.3: every expect key has a passing and a failing vector, every runner error code and every catalog
message is covered.

## Files and order

| Dir | What a vector pins |
|---|---|
| `verdicts/*.yaml` | evaluation: a case plus stored trajectories -> the verdict |
| `runner/*.yaml` | modes, thresholds, retries, early stop, staleness, skip and xfail, judges, with a scripted agent |
| `fixtures/*.fixture.json` | read then write a fixture with stable JSON: output equals the file byte for byte |
| `load/valid/*.yaml` | a case file that loads -> the normalized cases (`<name>.expected.json`) |
| `load/invalid/*.yaml` | a case file that fails -> the SpecIssues (`<name>.expected.json`) |
| `worlds/*.yaml` | simulated worlds: the snapshot diff, world paths, pack descriptors and tool semantics |
| `capture/<adapter>/` | a scripted model run through an adapter -> the normalized trajectory (owned by the adapter work) |
| `diff/*.yaml` | `trajectoryDiff(baseline, candidate)` -> `evals/trajectory_diff/v1` (LCS steps, argument diffs, deltas) |
| `import/*.yaml` | a vendor export in `import/samples/` -> the imported traces `{ id, format, trajectory }` |
| `replay/*.yaml` | the replay layer: secret masks, the exchange storage format, egress decisions, blocked counting, session-less traffic, child process environment, mode resolution |

Output order: `verdicts`, then `runner`, then `worlds`, then `diff`, then `import`, then `replay` (files sorted by path, recursively; vectors in file order), then
`fixtures` (sorted), then `load/valid`, then `load/invalid` (sorted). Sorting is by code point of the path relative to
`spec/conformance`, `/`-separated. Vector ids: `<rel path>#<vector name>` for YAML vector files, `<rel path>` for
fixtures and load vectors.

## Emit format

One line per vector: `stableJson({ "id": id, "output": output })` (core's stable JSON: sorted keys, ECMAScript
number printing, no whitespace), joined with `\n`, with a trailing `\n`.

## Verdict vectors (`verdicts/`)

```yaml
description: what this file covers
prices: { test-model: { input: 1, output: 5 } }   # optional, merged over the bundled table
judge: [ { passed: true, score: 0.8 } ]           # optional scripted judge (file default)
trajectories: [ ... ]                              # optional default for every vector in the file
vectors:
  - name: called passes in any order               # unique within the file
    expect: { tools: [hold, search] }              # shorthand for case { id: v, input: x, expect }
    # case: { ... }                                # or a full case document
    # trajectories: [ ... ]                        # override (one per run)
    # judge: [ ... ]                               # override
    expected: { ... }                              # the normalized verdict
```

Harness, per vector:
1. The case is `vector.case`, else `{ id: "v", input: "x", expect: vector.expect ?? {} }`. It is serialized with
   stable JSON and loaded through the real case loader as file `v.yaml` (so validation and defaults apply).
2. `runs` is set to `max(1, len(trajectories))`.
3. Config: prices from the file's `prices`; assertion plugins = the built-in conformance plugins (below); judges =
   `{ default: fakeJudge(script) }` when `judge` is given (verdicts consumed in order, a copy of each returned).
4. A memory fixture store holds `conformance/__fixtures__/v.fixture.json` = `{ id, runs: [{ trajectory }...] }`
   (no `case_hash`, no exchanges).
5. `runCase` on `{ case, file: "conformance/v.yaml", index: 0 }` with `mode: "rescore"`, `ci: false`, and a frozen
   clock (`now()` is always `Date.UTC(2026, 0, 1)` ms).
6. Output = the normalized verdict.

## Runner vectors (`runner/`)

```yaml
vectors:
  - name: ...
    mode: live | record | rescore | replay | auto
    env: { CI: "true" }                     # optional; ci is true when CI is set and not "", "0" or "false" (any case)
    case: { ... }                           # full case document
    fixture:                                # optional existing fixture at conformance/__fixtures__/v.fixture.json
      hash_from_case: true                  #   set case_hash to caseHash(case)
      case_hash: "sha256:..."               #   or a literal hash
      runs: [ { exchanges: [], trajectory: { ... } } ]   # no exchanges key = an imported trace
      cached_judgments:                     #   keyed with judgmentKey(judge, rubric, threshold, value)
        - { judge: default, rubric: ..., threshold: 0.7, value: ..., passed: false, score: 0.4, reason: ... }
    judge: [ { passed: true, score: 0.9 } ] # optional scripted judge (fakeJudge)
    agent:                                  # scripted agent: one step per agent invocation, in order
      - { output: "...", events: [...] }    # emit each event into the ambient sink, then return output
      - { crash: { type: RateLimitError, message: "429" } }   # emit events, then throw an error of that type
      - { calls: [ { world: ledger, tool: append, args: { item: a } } ], output: ok }  # world tools first
    expected:
      verdict: { ... }                      # normalized verdict
      calls: 3                              # how many times the agent was invoked
      fixture_written: true                 # whether the store's fixture object changed
      fixture: { ... }                      # present only when written (see below)
```

A step's `calls` run first, in order: `input.worlds[world].tool(tool).execute(args ?? {})`, each error swallowed
(a framework hands tool errors to the model). The scripted agent throws `ScriptExhausted: script exhausted` when called past its steps. A crash is an error whose
type (`name` in TS, the class name in Python) is `crash.type` and whose message is `crash.message`. Config: the
scripted agent is the default agent (no named agents), plugins and judges as for verdict vectors. `runCase` uses the
vector's mode, `ci`, the memory store and the frozen clock.

`fixture` (when written) is `{ id, case_hash (or null), runs: [{ output (or null), events: [event types], error
(or null) }], judgments? }` where `judgments` is the fixture's judgment map, keys included.

## Fixture vectors (`fixtures/`)

Output = `formatFixture(parseFixture(text))`: stable JSON with 2-space indent and a trailing newline. Expected = the
file's own text. Covers number printing (`1e-7`, `1e+21`, `0.30000000000000004`), raw non-ASCII and U+2028, escapes,
and key order by code point (U+FB01 sorts before U+1F600, unlike UTF-16).

## Load vectors (`load/`)

Input: the file text, loaded with `parseCaseFile(text, <file name>)`. Output: `{ cases: [normalized case...] }`, plus
`warnings` (same shape as issues, every case's warnings in case order) when there are any, or on a load error
`{ issues: [{ code, path, message, suggestion?, line?, column? }] }` (no `file`). Issues are sorted
by line, then column; issues without a position keep their order, after positioned ones.

## Normalization

The verdict is `evals/verdict/v1` without `duration_ms`, `file`, `mode`, and without each run's `trajectory`.
Wall-clock latency is 0 under the frozen clock.

## World vectors (`worlds/`)

```yaml
vectors:
  - name: ...
    diff: { before: { ... }, after: { ... } }      # -> { changes, replays }
  - name: ...
    paths: [ "$.refunds['R-1']", "$.items[*]" ]    # -> [{ path, concrete, pattern }]
  - name: ...
    descriptors: crm                               # -> { name, description, invariants, state, tools }
  - name: ...
    world: { use: payments, seed: { ... }, name: optional instance name }
    calls: [ { tool: create_charge, args: { ... } } ]
    # -> { calls, events, faults, end }
```

- `diff`: `changes` is the snapshot diff; `replays` is whether applying it to `before` gives `after` (deep equal).
- `paths`: each authored path parsed as a concrete path (`changed`) and as a pattern (`only_changed`,
  `not_changed`): the canonical form, or `{ error: message }`.
- `descriptors`: the world's name, description (or null), invariants, default state, and per tool `{ name,
  description (or null), input_schema }` from a fresh instance, in definition order.
- `world` + `calls`: a fresh instance; each call runs `tool(name).execute(args ?? {})` inside one sink. `calls` is
  `{ result }` (null for none) or `{ error: { type, message } }` (a ViewportError's code as the type, else the
  error's name in TS and class name in Python). `events` are every event in delivery order without `id`,
  `started_at` and `latency_ms`, with `parent_id` and `tool_call_id` replaced by the index of the event they name.
  `faults` is `[{ tool, error }]`. `end` is `{ state, changed }`, or `{ error }` when reading it fails (after a fault).

Worlds the vectors use: the packs (`crm`, `calendar`, `payments`, `inbox`) and `conformance/ledger`, registered by the
harness for every kind (verdict and runner configs pass it as `worlds`). Its state is `{ items: [], count: 0 }`;
`append { item }` pushes the item, increments `count` and returns `{ count }`; `append_then_fail { item, code }` pushes,
then raises `WorldError(code, "refused <item>")`; `append_then_crash { item }` pushes, then raises an error of type
`Kaput` with message `crashed on <item>`; `leak` sets `count` to NaN; `clear` sets `items` to `[]`; `emit_inside` emits
a `{ type: note }` event. Every tool returns null unless stated.

## Engine rules the vectors depend on

- Map-shaped expectations (`counts`, `approvals.status`, `agents.within`) are evaluated in code point order of their
  keys, not authoring order.
- `evals.nothing_captured` applies only when the case reads the trajectory (any of `tools`, `model_calls`, `budget`,
  `approvals`, `skills`, `agents`, `handoffs`, `events`) and `allow_empty` is not set.
- An approval's status is `status`, else its `decision` mapped `allow` -> `allowed`, `deny` -> `denied`, `ask` ->
  `pending`. `approvals` is the human stream: `decision: ask` events, once per `approval_id` (latest status wins; an
  event without one counts alone). `gated` is every approval event; its `status` map reads the latest event per
  `approval_id`, its `decision` map every event.
- Invariants (`expect.invariants`, `invariant/v1`): one assertion per invariant, `invariants.<name>`, after
  `events` and before `use`. An approval event without `status` reads its `decision` as above. Event times are RFC 3339 `started_at` parsed to epoch ms (fraction truncated); anything else is no time.
  A `{ file }` reference is read relative to the case file and inlined by the loader.
- Worlds (`world:` and `expect.world`): `use` defaults to the name under `world:` and resolves against the config's
  worlds, then the packs. The initial state is the world's default with the seed deep-merged (objects key by key;
  arrays, scalars and null replace). The end state is the initial state with every `world_change` of that world
  applied in trajectory order; a change whose parent is missing or of the wrong kind, an add whose key exists, or a
  remove or replace whose `before` differs is `world.<name>` failing with `world.mismatch`. Worlds are evaluated after
  invariants and before `use`, in code point order of their names: `fault` (every declared world with `world_fault`
  events, even without `expect.world`), then `state`, `changed`, `only_changed`, `not_changed`. Paths are compared in
  canonical form; `changed` is a sorted set (structural order: indexes numerically and before names, names by code
  point, parents first). `only_changed` passes when every changed path is at or under a pattern; `not_changed` fails
  on any changed path at, under or above a pattern (`*` matches one key or index). A world's shipped invariants are
  unioned before the case's own; `evals.nothing_captured` still reads only the authored expectations.
- Cost totals are rounded half up to 10 decimals: `floor(x * 1e10 + 0.5) / 1e10`.
- A judgment cache miss may call the judge unless the mode is `replay` or `rescore`; then it is
  `evals.judgment_missing`. `ci` plays no part.

## Built-in conformance plugins

Registered only by the conformance harness.

| Name | Behavior |
|---|---|
| `conformance/pass` | returns true (message `passed`) |
| `conformance/fail` | returns false (message `failed`) |
| `conformance/throw` | throws an error with message `kaput` |
| `conformance/options` | passes when `options.pass` is true; message is `options.message` when given |

## Diff vectors (`diff/`)

```yaml
vectors:
  - name: ...
    baseline: { events: [...], output: ..., latency_ms: ... }
    candidate: { ... }
    prices: { toy: { input: 1, output: 5 } }       # optional, merged over the bundled table
    invariants: [ { name: ..., never: { ... } } ]  # optional: report new violations
    source: imported                               # optional: written as baseline.source
```

Output = `trajectoryDiff(baseline, candidate, { prices, invariants, source })`. Rules the vectors pin:
- Steps align tool names by LCS. Among alignments of equal length, the one with more aligned calls whose arguments
  are equal wins; then, walking forward, a match comes before a removal, and a removal before an addition.
- Missing arguments read as null. `changed` steps carry the snapshot diff of the arguments (world paths, structural
  order). `output` holds both values only when they differ (deep equality, `1 == 1.0`).
- Deltas: `model_calls`; `tokens` (null when a model call reports no usage); `cost_usd` (usage.cost_usd, else the
  price table; null when a model is unpriced; rounded half up to 10 decimals); `latency_ms` (the trajectory's, else
  the sum of top-level events, else null; deltas rounded half up to microseconds).
- `violations`: per invariant, the candidate's violations beyond the baseline's count of that invariant.

## Import vectors (`import/`)

```yaml
vectors:
  - name: ...
    source: samples/langfuse-v2-observations.json   # a file or a directory, relative to the vector file
    redact: [ email ]                               # optional extra keys
    sample: 2                                       # optional: sampleTraces(n)
```

Output = `importTraces(source, { redact })` (then `sampleTraces`), each trace `{ id?, format, trajectory }`. Vendor
records become spans and go through the OTel mapping (`trajectoriesFromSpans`): Langfuse `GENERATION`/`TOOL`/`AGENT`,
LangSmith `run_type` `llm`/`tool`, Braintrust `span_attributes.type` `llm`/`tool`. Timestamps are RFC 3339 parsed
to milliseconds with sub-millisecond digits kept (no zone is UTC); Braintrust seconds are rounded to microseconds.
The trace root (earliest-starting record without a parent) gives `input`, `output` (its answer: `{output: x}`, the
last message, or a message's text), `started_at` and `latency_ms` (half up). JSONL segments and store records are
stitched with core's `stitch`. Redaction replaces values under the default and extra keys (case-insensitive) and
masks credential shapes in every string.

## Replay vectors (`replay/`)

Harnesses: `ts/src/replay/conformance.ts` and `viewportai.evals._replay._conformance`. One `op` per vector:

| `op` | Input | Output |
|---|---|---|
| `redact` | `input` string | `maskSecrets(input)` |
| `store` | `response: { status, headers?, body_text? \| body_base64? }` (header names lowercased) | `{ stored, live_untouched, replayed: { headers, body_base64 } }`: the stored exchange response, whether the live caller got the upstream bytes unchanged, and what replay serves from `stored` |
| `egress` | `mode` (default `replay`), `hosts?`, `allow_hosts?`, `host`, `port` | `serve`, `allow` or `block` |
| `blocked` | `mode`, `hosts?`, `allow_hosts?`, `attempts: [{ host, port, transport }]` | `{ blocked, message }`: each attempt whose egress is `block` is counted; `message` is `verdict.replay_blocked` or null |
| `mode` | `ci`, `flag?`, `env?`, `config?`, `ci_override?` | `{ mode, warning? }` from `resolveMode` / `resolve_mode` |
| `ci` | `vars` (environment variables) | `{ ci }` from `isCi` / `is_ci`: `CI` decides when set (`false` or `0` means not CI), else a CI system's own variable means CI |
| `child_env` | `allow_hosts` | `blackholeEnv` / `blackhole_env`: the proxy environment a child process gets under strict replay |
| `orphan` | `sessions: [{ allow_hosts? }]` (each a strict session), `host`, `port` | `{ egress, blocked }`: what a session-less connection may do, and each session's blocked count after it |

## Fake secrets

Data files cannot compute values, and a literal secret-shaped string trips secret scanners. Write each fake secret as `{{fake:<head>|<tail>}}`, split so neither half matches a scanner pattern (`{{fake:ghp_|abcdefghij...}}`). Both harnesses (and the tests that read `key-vectors.json`) replace `/\{\{fake:([^|}]*)\|([^}]*)\}\}/g` with `$1$2` in every string value when a file is loaded, so `input` and `expected` reproduce the original text exactly.
