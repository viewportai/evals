# @viewportai/evals

Tests for agents that act: assert which tools your agent called, with which arguments, in how many model round trips
and at what cost, offline in vitest or from the `viewport-evals` CLI.

```ts
import "@viewportai/evals/vitest"; // matcher types; add "@viewportai/evals/vitest" to setupFiles in vitest.config.ts
import { lte, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, stepCountIs, tool } from "ai";
import { expect, test } from "vitest";
import { z } from "zod";

const tools = {
  lookup_order: tool({
    inputSchema: z.object({ order_id: z.string() }),
    execute: async () => ({ status: "delivered", total: 42.5 }),
  }),
  issue_refund: tool({
    inputSchema: z.object({ order_id: z.string(), amount: z.number() }),
    execute: async () => ({ refund_id: "R-1001" }),
  }),
};

test("refunds a damaged order", async () => {
  // A scripted model, so the test needs no keys. With a real model, the first run records and CI replays.
  const model = script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 is on its way."),
  );

  const t = await trace(() =>
    generateText({ model: model.aiSdk(), tools, prompt: "Order A-1001 arrived damaged.", stopWhen: stepCountIs(5) }),
  );

  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).toHaveModelCalls(3);
});
```

Not yet on npm; the first release is planned for December 2026. Until then, install from source as the
[repository README](https://github.com/viewportai/evals#install) shows.

- Repository, examples and status: [github.com/viewportai/evals](https://github.com/viewportai/evals)
- Docs: [docs.getviewport.com/evals](https://docs.getviewport.com/evals)
- Python package: `viewport-evals` on PyPI, with identical verdicts for the same case files.

Apache-2.0.
