// vitest integration: matchers, repeated runs with a pass threshold, and YAML cases as tests.
// Run with `vitest run`; vitest.config.ts registers the matchers through `setupFiles`.
// Python counterpart (pytest marker): examples/python/pytest-marker/main.py
import "@viewportai/evals/vitest"; // types for the matchers that setupFiles registers
import { lte, repeat, trace } from "@viewportai/evals";
import { fakeTool, reply, script } from "@viewportai/evals/testing";
import { expect, test } from "vitest";

const issueRefund = fakeTool("issue_refund", { returns: { refund_id: "R-1001" } });

// #region matchers
test("matchers read the trace", async () => {
  const model = script(reply("Refund R-1001 is on its way."), { model: "claude-sonnet-4-6" });
  const t = await trace(async () => {
    await model.anthropic().messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 256,
      messages: [{ role: "user", content: "Refund A-1001" }],
    });
    await issueRefund.execute({ order_id: "A-1001", amount: 42.5 });
  });

  expect(t).toHaveCalledTool("issue_refund", { amount: lte(100) });
  expect(t).toHaveModelCalls(1);
  expect(t).toBeWithinBudget({ tokens: 1000, cost_usd: 0.01 });
  await expect(t).toMeet({ tools: { exactly: ["issue_refund"] } });
});
// #endregion matchers

// #region repeat
// A stand-in for a nondeterministic agent: it skips the lookup on every fifth run.
const lookupOrder = fakeTool("lookup_order", { returns: { status: "delivered", total: 42.5 } });
let calls = 0;
async function flakyAgent(): Promise<void> {
  if (calls++ % 5 !== 4) await lookupOrder.execute({ order_id: "A-1001" });
  await issueRefund.execute({ order_id: "A-1001", amount: 42.5 });
}

test(
  "refunds reliably",
  repeat({ runs: 5, passThreshold: 0.8 }, async () => {
    const t = await trace(() => flakyAgent());
    expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]); // 4/5 runs pass (need 4), so the test passes
  }),
);
// #endregion repeat
