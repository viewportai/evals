# AI SDK

A Vercel AI SDK 7 `generateText` agent with two tools, tested with no API keys. `script(...).aiSdk()` is a language
model that plays back a fixed conversation, so the test is deterministic and runs in milliseconds.

`trace()` captures through the AI SDK's telemetry hook (installed automatically), so the test asserts on what the
agent did, not just what it said: tool order, arguments and results, model calls, tokens and cost.

```bash
pnpm install
pnpm test
```

Swap `model.aiSdk()` for a real model, keeping the assertions. The first local
run records the model traffic to a fixture, and CI replays it.
