# Coding agent

A Claude Agent SDK agent fixes a bug in a tiny repo and runs its tests. Everything except the model is real: the
Claude Code child process reads the file, edits it and runs `node --test` in a temp workspace. The model is a
`script(...)` served on 127.0.0.1 by `model.claudeAgentSdk()`, so there are no keys and no network.

- `#region agent`: the agent uses `query` from `@viewportai/evals/claude-agent-sdk`, a drop-in for the SDK's
  `query`. Hooks capture tool calls; the message stream gives model calls, cost and the result.
- `#region workspace`: a two-file repo with a failing slug test.
- `#region test`: asserts the tool sequence (Read, Edit, Bash), arguments with matchers (`endsWith`, `contains`,
  `startsWith`), round trips, a token and cost budget, the file on disk and the real test output.

Takes about 3 seconds (the child process start dominates).

```bash
node scripts/run-examples.mjs coding-agent   # from the repo root, or: pnpm test
```

Python counterpart: `examples/python/coding-agent`.
