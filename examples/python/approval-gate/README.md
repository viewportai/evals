# Approval gate

The example at the top of the repo README. A LangGraph agent asks a human to approve a campaign send for one
audience, then sends to two. Its final answer, "Sent to both audiences.", looks fine. The invariant
"approval before any send", correlated per audience with `same: $.args.audience`, catches the second send and names
the exact event, the rule it broke, and the nearest approval that did not count.

`main.py` is a plain script: it prints `t.upholds(rule).message`. In a test you would write
`assert t.upholds(rule)` and pytest shows the same message. `make docs` runs this file and checks its output against
the README byte for byte.

No API keys: the model is a `script(...)` from `viewportai.evals.testing`.

```bash
node scripts/run-examples.mjs approval-gate   # from the repo root, or: uv run --project ../../../python python main.py
```

TypeScript counterpart (Vercel AI SDK, same rule, same message): `examples/ts/approval-gate`.
