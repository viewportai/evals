# Coding agent

A Claude Agent SDK agent fixes a bug in a tiny repo and runs its tests. Everything except the model is real: the
Claude Code child process reads the file, edits it and runs `python3 -m unittest` in pytest's `tmp_path`. The model
is a `script(...)` served on 127.0.0.1 by `model.claude_agent_sdk()`, so there are no keys and no network.

- `# region agent`: the agent uses `query` from `viewportai.evals.claude_agent_sdk`, a drop-in for the SDK's
  `query`. Hooks capture tool calls; the message stream gives model calls, cost and the result. Read the stream to
  the end so the child process exits inside the event loop.
- `# region workspace`: a two-file repo with a failing slug test.
- `# region test`: asserts the tool sequence (Read, Edit, Bash), arguments with matchers (`ends_with`, `contains`,
  `starts_with`), round trips, a token and cost budget, the file on disk and the real test output.

Needs the `claude-agent-sdk` extra (`pip install "viewport-evals[claude-agent-sdk]"`). Takes about 3 seconds.

```bash
node scripts/run-examples.mjs coding-agent   # from the repo root, or: pytest main.py
```

TypeScript counterpart: `examples/ts/coding-agent`.
