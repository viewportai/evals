# Model swap

Qualify a cheaper model on evals before switching: the same support suite runs on `claude-sonnet-4-6` and
`claude-haiku-4-5`, and the report shows pass rate, cost and latency side by side. In this run the cheaper model
refunds the whole order in two runs of three, so it does not qualify.

- `# region world`: a shop on the `payments` pack with `lookup_order` and `issue_refund`.
- `# region agent`: a tool-use loop that calls the model the run names (`model` on the case input), and scripted
  fakes per model and case. In your project these are recordings, one fixture per model
  (`<case>.<model>.fixture.json`).
- `# region config`: the matrix as `models` in the config; `viewport-evals run --model a,b` does the same from the CLI.
- `# region test`: runs both models, prints the table, and checks the pass rates and that the cheaper model fails
  `partial-refund`. A second test narrows the matrix to one model, as `--model` does.
- `evals/partial-refund.yaml`: `runs: 3` with `pass_threshold: 0.6` (two of three must pass), plus a `when` block
  that gives `claude-haiku-*` a tighter token budget. `evals/where-is-my-order.yaml`: a read-only case with a
  `when` block for one model.

```text
model              pass  fail  error  pass rate       cost  latency
claude-sonnet-4-6     2     0      0     100.0%  $0.006876    0.01s
claude-haiku-4-5      1     1      0      50.0%   $0.00102    0.02s
```

No API keys: the models are `script(...)` fakes.

```bash
node scripts/run-examples.mjs model-swap   # from the repo root, or: pytest main.py
```

TypeScript counterpart: `examples/ts/model-swap`.
