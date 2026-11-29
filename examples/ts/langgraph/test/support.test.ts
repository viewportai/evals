import { lte, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { expect, test } from "vitest";
import { supportAgent } from "../src/agent.js";

test("the ReAct agent looks up the order and refunds it", async () => {
  const model = script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 for $42.50 is on its way."),
    { model: "claude-sonnet-4-6" },
  );
  const run = supportAgent(model.langgraph());

  const t = await trace(() => run("Order A-1001 arrived damaged."));

  expect(t.agents.map((a) => a.name)).toEqual(["support"]);
  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t).toHaveModelCalls(3);
  expect(t).toBeWithinBudget({ tokens: 2000, cost_usd: 0.01 });
  expect(t.output).toContain("R-1001");
  model.assertConsumed();
});

test("concurrent traces keep each graph's tools in its own trajectory", async () => {
  const orders = ["A-1001", "A-1002"];
  const traces = await Promise.all(
    orders.map(async (order_id) => {
      const model = script(toolCall("lookup_order", { order_id }), reply(order_id));
      const run = supportAgent(model.langgraph());
      const captured = await trace(() => run(order_id), { fixture: false });
      model.assertConsumed();
      return captured;
    }),
  );
  for (const [index, captured] of traces.entries()) {
    expect(captured.agents.map((agent) => agent.name)).toEqual(["support"]);
    expect(captured.toolCalls.map((call) => call.args)).toEqual([{ order_id: orders[index] }]);
    expect(captured.output).toBe(orders[index]);
  }
});
