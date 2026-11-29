# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and both packages follow semantic versioning in lockstep.

## [0.1.1] - 2026-11-30

Docs and packaging: registry-first install instructions, runnable quickstarts in the npm and PyPI READMEs, and corrected status text, a LICENSE file and a tests-free sdist for `viewport-evals`. No code changes.

## [0.1.0] - 2026-11-29

First release of `@viewportai/evals` (npm) and `viewport-evals` (PyPI), built on Viewport Core.

### Added

- `trace()` in both languages: captures an agent run as a `trajectory/v1` and asserts on it in code (`called`,
  `tool_names`, `meets`, `upholds`, `violations`, `within`, `diff`), with vitest matchers and a pytest plugin.
- Case spec `evals/case/v1`: YAML cases asserting tools (order, exact sets, per-call argument and result matchers,
  globs), model calls, token, cost and latency budgets, output, errors, approvals and gated actions, skills, agents
  and handoffs, events, and plugins under `use`. Repeated runs with `runs` and `pass_threshold`.
- Record and replay at the HTTP boundary (httpx in Python; fetch and undici in Node; a local proxy for the Claude
  Agent SDK's child process), with modes `auto`, `replay`, `record`, `rescore` and `live`. Auth headers are never
  stored.
- Invariants (`expect.invariants`, `invariant/v1` from Viewport Core): `after`, `not_after`, `followed_by`, `limit`
  and `never`, failing closed, with messages that name the offending event.
- Worlds: stateful fakes whose tools act on JSON state, with end-state assertions (`expect.world`) and crm,
  calendar, payments and inbox packs.
- Simulated time: a simulated clock, multi-episode cases, and DBOS durable workflows in Python.
- Simulated users: a turn-producer hook and an openevals bridge.
- Trace-to-test: `viewport-evals import` for Langfuse, LangSmith, Braintrust and files, `replay: { tools: recorded }`,
  `expect.baseline` and `viewport-evals diff`.
- Model matrix (`run --model a,b`, `expect.when`) and flake detection (`run --repeat N`).
- Reporters (pretty, json, junit, github, markdown) and score exporters (Langfuse, Braintrust, LangSmith, Phoenix,
  OpenTelemetry).
- Results directory and the results viewer, served by `viewport-evals ui` and shipped inside both packages.
- Adapters in both languages: Anthropic and OpenAI SDKs, LangGraph, OpenAI Agents SDK, Claude Agent SDK and
  OpenTelemetry; the Vercel AI SDK in TypeScript. Scripted model fakes (`script(...)`) for each, so tests need no
  keys.
- Bridges: a Promptfoo assertion (TypeScript) and a Pydantic Evals evaluator (Python) that run Viewport `expect`
  blocks inside those tools.
- The `viewport-evals` CLI in both languages: `run`, `validate`, `show`, `schema`, `init`, `import`, `diff`, `ui` and
  `results reindex`. `migrate` (pre-v1 cases and fixtures) is TypeScript only, because the pre-v1 format was; the
  Python CLI points to it.
- A shared message catalog and a cross-language conformance suite: both languages give identical verdicts.
- Keyless examples (most in both languages) and docs that include their code from them.
- A JSON Schema for the shared price table (`evals/pricing/v1`).
- `run_cases` / `runCases` drive reporters (`reporters=[...]`) and write the results directory (`results=True` or a
  directory) exactly as `viewport-evals run` does, so `run.json` is finalized. `config` is optional in both
  languages (Python `RunOptions` no longer needs it) and resolves from the project like the CLI.
- Loading cases by glob (the pytest plugin, `load_cases` / `loadCases`, `run_cases`, `viewport-evals run` and
  `validate`) keeps only Viewport case files (a `$schema` naming the case schema, or a top-level `input` or
  `cases`). Other YAML under `evals/` is skipped; one that looks like a mistyped case warns `not a case file?`.
- `input.script` approval steps take `edited_args` (approve with edits, `status: approved` only). The agent gets it
  in `CaseInput.event`. A step is input, never evidence: it is not recorded as an `approval` event.
- An invariant whose `each` matches no event in a run still passes, but its assertion carries a `note`
  (`invariants.note.unmatched`) that the pretty reporter prints, so a vacuous guard no longer passes silently.
- `collect` in `[tool.viewport.evals]`: `false` stops the pytest plugin from collecting YAML cases (for hosts whose
  cases need setup pytest does not do), and a list of globs narrows what it collects.
- `viewport-evals ui` without a viewer bundle (a source checkout, or a package vendored from git) prints how to build
  one (`make build-dist`, or the viewer build plus `scripts/copy-viewer.mjs`) or pass `--bundle <dir>`.

### Fixed

- The YAML case runner installs framework adapters from `instrument` (config or `VIEWPORT_EVALS_INSTRUMENT`), like
  `trace()` does. A case agent on LangGraph, the OpenAI Agents SDK or the AI SDK is captured without wrapping itself
  in `trace()`; `instrument: false` turns capture off.
- A framework function tool that calls a world tool (or any core-recorded tool) of the same name counts once in
  `tools`, invariants and budgets. Tool calls from different capture layers now dedupe by call id, nesting, time or
  equal arguments; the kept call carries the agent parent and its `world_change`.
- Costs and cost budgets print rounded to 10 decimals with trailing zeros trimmed (`$0.0000004`), in messages,
  reporters, `show` and the viewer. They used to round to 6 decimals, so a tiny budget printed as `$0`. Both
  languages, through the catalog's `usd` rule, with a vector.
- The viewer's attempt summary shows the cost the CLI reports (the verdict's priced `cost_usd`, to 10 decimals)
  instead of `-` when the trajectory's events carry no cost.

### Security

- Results files, reporters and exporters are masked in every mode. Replay, live and auto runs used to write
  trajectories, outputs and messages to the results directory (`report.json`, `verdict.json`, attempt, world and
  invariants files), to every reporter and to every exporter unmasked; only record mode masked. Each run's
  trajectory, its streamed header and events, and error messages now get the fixtures' masks and
  `replay.redact_trajectory`, and assertions read the masked values in every mode.
- A streamed response is masked per content block before it is stored. Masking used to run per SSE event, so a key
  the model streamed in small `text_delta`, `input_json_delta`, `delta.content`, tool argument or Responses deltas
  survived in the fixture and could be rejoined. The deltas of each block are now joined, and a block holding a
  credential is stored merged (masked text in the first delta, later deltas empty, logprobs dropped), which the
  Anthropic and OpenAI SDKs replay as before. Both languages, with vectors.
- `import` redacts every key with a credential segment (`secret`, `password`, `passwd`, `pwd`, `token`,
  `credential(s)`, `cookie`, `authorization`, `auth`) or compound (`api_key`, `private_key`, `client_secret`,
  `access_key`, `secret_key`), split on `-`, `_`, spaces and camelCase. `client_secret`, `token`, `db_password` and
  `private_key` used to pass through; `author` and `session_id` stay readable. Both languages, with vectors.
- The default LLM judge fences the graded value in a per-call random `<value-NONCE>` tag, says it is data, and
  neutralizes closing tags inside it; `parseJudgeAnswer` / `parse_judge_answer` read only the last JSON object of
  the answer and require `passed` or `score` with the right types. The value used to sit in plain `<value>` tags and
  the first JSON object won, so graded output could close the block or plant a passing verdict. Both languages,
  with vectors.
- The markdown reporter (PR comments, `$GITHUB_STEP_SUMMARY`) puts case ids, file names, model output, tool results
  and error messages in code spans (fenced longer than any backtick run inside, one line each) and in HTML-escaped
  `<code>` in the `<summary>` line, so a reply cannot inject HTML, close the `<details>` block, add a link, autolink
  a bare URL or `www.` address, mention `@user` or `@org/team`, or reference `#123`.
- The results directory refuses a path inside the project whose directory resolves outside it, as the fixture
  store does, so a committed `.viewport` symlink cannot send results elsewhere. Both languages.
- `serveScript` and `ScriptServer` refuse a request whose Host is not their loopback address and port (DNS
  rebinding).
- `@viewportai/evals` declares `engines.node` `>=22.3`, the runtime Viewport Core needs.

### Not in this release

- Temporal time-skipping bridge.
- Pydantic AI and Mastra adapters.
- A library of ready-made LLM judges (the judge interface and `llm_judge` / `llmJudge` are included).

### Known limits in 0.1.0

Security-relevant limits (replay egress, CI detection, masking, masked tool arguments, file writes, LLM judges) are
listed in [SECURITY.md](SECURITY.md#known-limits-in-010). Others:

- Replaying HTTP exchanges recorded in one language from the other is best effort, because provider SDKs send
  different defaults. Trajectories, and therefore `rescore`, are fully portable.
- Temporal is not bridged: there is no time-skipping integration for Temporal workflows.
- The simulated clock patches timers only when asked (`patch="timers"`); the default patches wall-clock reads only.
  In Python, concurrent `patch="timers"` scopes share one event loop timeline, and uvloop is not supported.
- The sync `DBOS.start_workflow` runs on DBOS's thread pool, which does not inherit the trace's context: its sleeps
  run in real time and its events are not captured. Use `DBOS.start_workflow_async`.
- The test servers `serveScript` (TypeScript) and `ScriptServer` (Python) check for a loopback Host naming their port,
  as the replay proxy does, but take no path token, so a recording made through one replays in a later process.
  Another process on the same machine can call one while it runs; it serves only scripted replies.
- Python records model calls through `httpx` only; a `boto3` or `requests` model call is blocked in replay rather than
  recorded.
- `migrate` is TypeScript only, because the pre-v1 format was.
- The multi-episode runner's settle step waits for worker threads in Python; TypeScript still settles each script step
  with a short fixed real-time wait, so thread work slower than that can land in the next episode.
- Since core 0.1.0, a gated `tool_call` (refused, or waiting on an approval) emits no start event, and arguments a plain
  middleware rewrote without `next()` are recorded as what ran (`substituted_by: "unrecorded middleware"`). Evals'
  assertions read finished events only, but the viewer timeline and custom assertions over start events have not
  been re-checked against this.
- Masking of exchange bodies and the LLM judge prompt were hardened in the last review round; that round's fixes are
  covered by CI, and an outside review of them continues after release.

## Planned for v0.2

- Judging agents whose episodes run on a durable queue: a case run reads its trajectory from a durable store
  (`read_trajectory(store, id)`), so cases can drive the real queue path instead of calling the workflow inline.
- Fixture or session hooks for collected YAML items in the pytest plugin (a database, a launched DBOS, fake servers),
  for example a `pytest_viewport_case_setup` hook or a fixture name in config.
- Synchronous world tool execution (`instance.call(name, args)`) for hosts whose tool layer is synchronous, such as
  DBOS steps.
- Append cases to an open results run (a shared results-run handle across `run_cases` calls).
