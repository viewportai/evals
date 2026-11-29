# Approval gate

The example at the top of the repo README. A LangGraph agent sends a campaign to two audiences through a hand-rolled
approval gate. The gate has a bug: it asks a human once per run, not once per send. The final answer, "Sent to both
audiences.", looks fine.

The test checks the world, not the path:

- **What changed.** `send_campaign` acts on a `campaigns` world, so `w.changed` shows both sends landed.
- **Guard rules.** The invariant "approval before any send" (`after` an approval event, correlated with
  `same: $.call_id`) catches the second send and names the exact event, the rule it broke, and the nearest approval
  that did not count. A turn budget (`model_calls`) and a token and cost budget (`budget`) pass.

`main.py` is a plain script that prints each assertion. In a test you would write `assert t.meets({...})` and pytest
shows the failing message. `make docs` runs this file and checks its output against the README byte for byte.

No API keys: the model is a `script(...)` from `viewportai.evals.testing`.

```bash
node scripts/run-examples.mjs approval-gate   # from the repo root, or: uv run --project ../../../python python main.py
```

TypeScript counterpart (Vercel AI SDK, same world, same rules, same output): `examples/ts/approval-gate`.
