# OpenAI Agents SDK

An OpenAI Agents SDK `Runner` with a triage agent that hands off to a support agent, tested with no API keys.
`script(...).openaiAgents()` is a `Model` that plays back a fixed conversation, handoff included.

`trace()` registers a tracing processor automatically, so the test asserts on the run itself: which agents ran,
what each one called (`t.within("support")`), arguments, model calls, tokens and cost.

```bash
pnpm install
pnpm test
```

Pass `"gpt-5"` instead of `model.openaiAgents()` to record a real run once and replay it
in CI.
