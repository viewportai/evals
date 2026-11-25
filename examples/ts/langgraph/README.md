# LangGraph example adapter

Viewport Evals does not depend on LangGraph. This folder shows how to adapt a LangGraph.js
graph into the normalized trajectory the core evaluates.

`langgraph-adapter.mjs` consumes `graph.streamEvents(input, { version: "v2" })` and records:

| LangGraph event                 | Trajectory event                                             |
| ------------------------------- | ------------------------------------------------------------ |
| `on_chat_model_end`             | `model_call` with `usage_metadata` tokens and the model name |
| `on_tool_start` / `on_tool_end` | `tool_call` with args, result and latency                    |
| `on_tool_error`                 | `tool_call` with `error`                                     |
| outermost `on_chain_end`        | final state, mapped to `output`                              |

Use it in your config:

```js
import { defineConfig } from "@viewportai/evals";
import { langgraphAgent } from "./langgraph-adapter.mjs";
import { graph } from "./src/graph.js";

export default defineConfig({
  agents: { planner: langgraphAgent(graph) },
});
```

For a Python LangGraph service, the simplest path is tracing: export OpenTelemetry spans with
GenAI semantic conventions, then turn a trace into a fixture with
`viewport-evals import trace.json --case <id> --out cases/__fixtures__/<id>.json`.
