# Quickstart

The README quickstart, made real. A small support agent on the Anthropic Messages API acts on a simulated shop
(`src/shop.ts`), tested two ways, with no API keys: the model is a `script(...)` from `@viewportai/evals/testing`.

- `test/support.test.ts`: `trace()` plus the vitest matchers. It asserts what changed in the shop first
  (`world.changed`, `world.state`), then the guard rules (`delete_account` never called, a turn and cost budget), and
  checks the tool order last, because the refund amount comes from the lookup.
- `evals/refund-happy-path.yaml`: the same expectations as a YAML case, run by `viewport-evals run` through the agent
  and world registered in `viewport.config.ts`. Its fixture is committed, so CI replays it.

```bash
pnpm install
pnpm test          # vitest, then viewport-evals run
```

To use a real model, drop the `refundScript()` call and pass `new Anthropic()`. The first local run records a
fixture; CI (`CI=true`) replays it.
