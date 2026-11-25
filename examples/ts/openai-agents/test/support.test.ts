import { lte, trace } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { expect, test } from "vitest";
import { runSupport } from "../src/agent.js";

test("triage hands off to support, which refunds the order", async () => {
  const model = script(
    toolCall("transfer_to_support", {}),
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 for $42.50 is on its way."),
    { model: "gpt-5" },
  );

  const t = await trace(() => runSupport(model.openaiAgents(), "Order A-1001 arrived damaged."));

  expect(t.agents.map((a) => a.name)).toEqual(["triage", "support"]);
  expect(t.within("support").toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t).toHaveModelCalls(4);
  expect(t).toBeWithinBudget({ tokens: 2000, cost_usd: 0.01 });
  expect(t.output).toContain("R-1001");
  model.assertConsumed();
});
