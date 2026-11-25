# LangGraph

A LangGraph.js ReAct agent (`createReactAgent`) with two tools, tested with no API keys. `script(...).langgraph()` is
a LangChain chat model that plays back a fixed conversation, tool calls included, so the real graph runs end to end.

`trace()` hooks LangChain's callback system automatically: model calls, tool calls with arguments and results, and
the agent node all land in the trace, so you assert on trajectory (`t.toolNames`, `toHaveCalledTool`,
`toBeWithinBudget`) instead of only the final message.

```bash
pnpm install
pnpm test
```

Swap `model.langgraph()` for `new ChatAnthropic(...)` to record a real run once and
replay it in CI.
