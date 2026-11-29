# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and both packages follow semantic versioning in lockstep.

## [0.1.0] - Unreleased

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

### Fixed

- The YAML case runner installs framework adapters from `instrument` (config or `VIEWPORT_EVALS_INSTRUMENT`), like
  `trace()` does. A case agent on LangGraph, the OpenAI Agents SDK or the AI SDK is captured without wrapping itself
  in `trace()`; `instrument: false` turns capture off.

### Not in this release

- Temporal time-skipping bridge.
- Pydantic AI and Mastra adapters.
- A library of ready-made LLM judges (the judge interface and `llm_judge` / `llmJudge` are included).
