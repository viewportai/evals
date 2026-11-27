# Approval gate

The example at the top of the repo README. A Vercel AI SDK agent asks a human to approve a campaign send for one
audience, then sends to two. Its final answer, "Sent to both audiences.", looks fine. The invariant
"approval before any send", correlated per audience with `same: $.args.audience`, catches the second send and names
the exact event, the rule it broke, and the nearest approval that did not count.

`main.ts` is a plain script: it prints `t.upholds(rule).message`. In a test you would write
`expect(t).toUphold(rule)` and the same message becomes the failure. `make docs` runs this file and checks its output
against the README byte for byte.

No API keys: the model is a `script(...)` from `@viewportai/evals/testing`.

```bash
node scripts/run-examples.mjs approval-gate   # from the repo root, or: pnpm test
```

Python counterpart (LangGraph, same rule, same message): `examples/python/approval-gate`.
