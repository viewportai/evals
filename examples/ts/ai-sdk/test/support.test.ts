import { lte, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { expect, test } from "vitest";
import { supportAgent } from "../src/agent.js";

test("looks up the order, refunds it, and stays in budget", async () => {
  const model = script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 for $42.50 is on its way."),
    { model: "claude-sonnet-4-6" },
  );

  const t = await trace(() => supportAgent(model.aiSdk(), "Order A-1001 arrived damaged."));

  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t.calls("lookup_order")[0]?.result).toEqual({ order_id: "A-1001", status: "delivered", total: 42.5 });
  expect(t).toHaveModelCalls(3);
  expect(t).toBeWithinBudget({ tokens: 2000, cost_usd: 0.01 });
  expect(t.output).toContain("R-1001");
  model.assertConsumed();
});
