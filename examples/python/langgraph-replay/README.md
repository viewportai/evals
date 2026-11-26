# LangGraph replay

A LangGraph support agent refunded a cracked kettle in production, and Langfuse traced it. One command turns that
trace into a regression test; the new version of the agent then runs against the trace's real tool responses, and
the test asserts how its behavior differs from production.

- `langfuse-export.json`: the production trace (a crafted sample in Langfuse's documented trace export format).
- `# region import`: `uv run viewport-evals import langfuse-export.json --case refund-from-prod --tag golden` wrote
  `evals/refund-from-prod.yaml` and its fixture (the run is the trace, `source: imported`);
  `run --mode rescore --accept` filled the `~` placeholders. Online, `import langfuse:<trace id>` does the same
  with `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`.
- `# region tools`: the real tools call production systems; they are plain core tools, and a replaying run serves them from the trace.
- `# region yaml`: the case runs the new version with `replay: { tools: recorded }`, and `expect.baseline` checks
  the behavior diff against production: same tools and arguments, cost within 20%.
- `# region diff`: a regressed version skips the lookup and refunds the whole order. `t.diff(baseline)` shows the removed
  call and the changed arguments, and `RecordedTools` (served through `tool_server`) refuses the refund production never made.

No API keys: the model is a `script(...)` from the testing helpers.

```bash
node scripts/run-examples.mjs langgraph-replay   # from the repo root, or: pytest main.py
```

TypeScript counterpart: `examples/ts/langgraph-replay`.
