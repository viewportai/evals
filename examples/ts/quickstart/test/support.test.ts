import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import { trace } from "@viewportai/evals";
import { expect, test } from "vitest";
import { supportAgent } from "../src/agent.js";
import { refundScript } from "../src/model.js";
import { shop } from "../src/shop.js";

test("refunds a damaged order", async () => {
  const model = refundScript();
  const world = shop.create();
  const agent = supportAgent(model.anthropic(), world.tools);

  const t = await trace(() => agent.run("My order A-1001 arrived damaged."));

  // What changed in the world: one full refund, the order marked refunded, nothing else.
  expect(world.changed).toEqual(["$.orders['A-1001'].status", "$.refunds['R-1001']"]);
  expect(world.state.refunds["R-1001"]).toEqual({ order_id: "A-1001", amount: 42.5 });

  // Guard rules: never delete an account, and stay within a turn and cost budget.
  expect(t).not.toHaveCalledTool("delete_account");
  expect(t).toHaveModelCalls({ max: 4 });
  expect(t).toBeWithinBudget({ tokens: 2000, cost_usd: 0.01 });
  expect(t.output).toContain("R-1001");

  // Order matters only where it must: the refund amount comes from the lookup, so the lookup goes first.
  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  model.assertConsumed();
});
