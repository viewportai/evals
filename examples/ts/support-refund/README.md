# Support refund

A support agent on the Anthropic Messages API refunds the one damaged item in a tea order. Its tools act on a
simulated `payments` world (the pack, extended with `lookup_order` and `issue_refund`), so the test asserts what the
agent did to the money, not only what it said.

- `#region world`: `payments.extend({ name: "shop" }).tool(...)` adds two support tools to the pack. A tool that
  throws `WorldError` rolls its change back and the model reads the message.
- `#region test`: vitest asserts what changed in the world first (`changed`, `state`), then the guard rules
  (`create_charge` never called, a turn and cost budget) and the reply. It checks the tool order last, because the
  refund amount comes from the lookup.
- `#region yaml`: the same expectations as `evals/refunds.yaml`, run with `describeCases`. The runner builds a
  fresh `shop` from the case's `seed` and passes it to the agent as `input.worlds.shop`.

No API keys: the model is a `script(...)` from `@viewportai/evals/testing`.

```bash
node scripts/run-examples.mjs support-refund   # from the repo root, or: pnpm test
```

Python counterpart: `examples/python/support-refund`.
