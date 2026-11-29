import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import { lte, trace } from "@viewportai/evals";
import { expect, test } from "vitest";
import { supportAgent } from "../src/agent.js";
import { refundScript } from "../src/model.js";

test("refunds a damaged order", async () => {
  const model = refundScript();
  const agent = supportAgent(model.anthropic());

  const t = await trace(() => agent.run("My order A-1001 arrived damaged."));

  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t).toHaveModelCalls(3);
  expect(t).toBeWithinBudget({ tokens: 2000, cost_usd: 0.01 });
  expect(t.output).toContain("R-1001");
  model.assertConsumed();
});
