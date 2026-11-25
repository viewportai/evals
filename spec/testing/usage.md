# Scripted model fakes: shared semantics

`script(...)` in `@viewportai/evals/testing` and `viewportai.evals.testing` must behave identically, so a test
ported between languages captures the same trajectory. This file is normative for both.

## Steps

| Builder | TS | Python | One model turn that |
|---|---|---|---|
| tool call | `toolCall(name, args?, { id?, usage? })` | `tool_call(name, /, *, id=None, usage=None, **args)` | calls one tool |
| invalid tool call | `toolError(name, raw?)` | `tool_error(name, raw="{")` | calls a tool with arguments that are not valid JSON (`raw`, default `{`), so the framework rejects it before execution (`invalid_tool_call`) |
| reply | `reply(text, { usage? })` | `reply(text, *, usage=None)` | answers with text and stops |
| parallel | `turn(...steps, { usage? })` | `turn(*steps, usage=None)` | merges the calls (in order) and the text of its parts |
| branch | `when(test, step)` | `when(test, step)` | is served only when `test(request)` is true; otherwise the step is skipped and the next one is tried |

A step is consumed by one request. Running past the end raises `evals.script_exhausted` with the request number
and the last message of the unexpected request. `assertConsumed()` / `assert_consumed()` raises
`evals.script_exhausted` when steps are left (message: `script has N unconsumed turn(s)`).

## Ids

- Response ids: `fake_<n>`, `n` the 1-based index of the served turn.
- Tool call ids: the given `id`, else `call_<n>_<k>` (`k` the 1-based position of the call in its turn).
- Model name: `options.model`, default `fake-model`. Provider: `fake`.

## Usage (when not given)

For the served turn `n` (1-based):

- `output_tokens = max(1, ceil(L / 4))` where `L` is the length in Unicode code points of
  `stableJson({ "calls": [{ "args": <args, or the raw string for toolError>, "name": <name> }, ...], "text": <text or ""> })`
  (core's stableJson, no indent: sorted keys, ECMAScript number printing).
- `input_tokens = 100 + sum(output_tokens of turns 1..n-1)`.

Fields given in `usage` replace the computed ones; other fields (`cache_read_tokens`, `cache_write_tokens`) are
passed through.

## Events

Each served turn emits one `model_call` into the ambient sink:
`{ type: model_call, model, provider: fake, response_id: fake_<n>, usage, finish_reason, attributes: { viewport.evals.source: spans } }`.
`finish_reason` is `tool_calls` when the turn has calls, else `stop`. Fake events rank lowest in dedupe, so a
framework adapter or client wrapper that sees the same response id wins and keeps its own shape.
