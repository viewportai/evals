# Marketing send

A marketing agent drafts a campaign and sends it to two audiences. `policies/campaigns.yaml` is the policy Viewport
HITL enforces at runtime; its `invariants:` say every send needs an approval first (`after` an approval, correlated
by `same: $.call_id`) and each audience gets at most one send a day (`limit` by `$.args.audience`, `per: 24h`).
The test loads the same file with `load_invariants` and checks the rules over the whole run.

- `# region review`: a scripted reviewer, written as a core tool middleware, approves each send and records the
  `approval` event HITL would record. No HITL dependency.
- `# region pass`: a reviewed run upholds the policy (`assert t.upholds(POLICY)`).
- `# region fail`: a run with the gate dropped and a resend breaks both rules. `t.violations(POLICY)` names each
  offending event by its position and says why.

No API keys: the model is a `script(...)` from `viewportai.evals.testing`.

```bash
node scripts/run-examples.mjs marketing-send   # from the repo root, or: pytest main.py
```

TypeScript counterpart: `examples/ts/marketing-send`.
