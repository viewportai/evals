# @viewportai/evals

Tests for agents that act. Test the world, not the path: assert what your agent changed in a simulated world and the
rules it must never break (a tool it must never call, an approval before a side effect, a turn and cost budget),
offline in vitest or from the `viewport-evals` CLI. Pin the tool sequence only where order truly matters.

```ts
import "@viewportai/evals/vitest"; // matcher types; add "@viewportai/evals/vitest" to setupFiles in vitest.config.ts
import { defineWorld, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, stepCountIs, tool } from "ai";
import { expect, test } from "vitest";
import { z } from "zod";

// A simulated shop: plain JSON state plus a tool that changes it.
const shop = defineWorld({ name: "shop", state: { refunds: {} as Record<string, { amount: number }> } }).tool(
  "issue_refund",
  {
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "number" } },
      required: ["order_id", "amount"],
    },
  },
  (state, { order_id, amount }) => {
    state.refunds[order_id] = { amount };
    return "refunded";
  },
);

test("refunds a damaged order", async () => {
  const world = shop.create();
  const tools = {
    lookup_order: tool({
      inputSchema: z.object({ order_id: z.string() }),
      execute: async () => ({ status: "delivered", damaged: true, total: 42.5 }),
    }),
    issue_refund: tool({
      inputSchema: z.object({ order_id: z.string(), amount: z.number() }),
      execute: (args, { toolCallId }) => world.tool("issue_refund").execute(args, { callId: toolCallId }),
    }),
  };
  // A scripted model, so the test needs no keys. With a real model, the first run records and CI replays.
  const model = script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 is on its way."),
  );

  const t = await trace(() =>
    generateText({ model: model.aiSdk(), tools, prompt: "Order A-1001 arrived damaged.", stopWhen: stepCountIs(5) }),
  );

  // What changed in the world.
  expect(world.changed).toEqual(["$.refunds['A-1001']"]);
  expect(world.state.refunds["A-1001"]).toEqual({ amount: 42.5 });

  // Guard rules: a tool it must never call, and a turn and token budget.
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t).toHaveModelCalls({ max: 4 });
  expect(t).toBeWithinBudget({ tokens: 2000 });

  // Order matters here: the refund amount comes from the lookup.
  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
});
```

```sh
npm install -D @viewportai/evals ai zod vitest    # or: pnpm add -D @viewportai/evals ai zod vitest
```

The example above imports the AI SDK (`ai`), `zod` and `vitest`; save it as `refunds.test.ts` and run `npx vitest run`.
The package also installs a `viewport-evals` command (run YAML cases, show recorded runs, serve the results viewer):
`npx -p @viewportai/evals viewport-evals --help`.

Needs Node 22.3 or later. To build from source, see the [repository README](https://github.com/viewportai/evals#from-source).

- Repository, examples and status: [github.com/viewportai/evals](https://github.com/viewportai/evals)
- Docs: [docs.getviewport.com/evals](https://docs.getviewport.com/evals)
- Python package: `viewport-evals` on PyPI, with identical verdicts for the same case files.

Apache-2.0.
