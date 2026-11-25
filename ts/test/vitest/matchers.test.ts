import "../../src/vitest/setup.js";
import { type Event, emit } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { lte, trace } from "../../src/index.js";
import { currentTraceFixture } from "../../src/trace/context.js";
import { verdictFailure } from "../../src/vitest/cases.js";

const run = () =>
  trace(
    () => {
      emit({ type: "model_call", model: "claude-haiku-4-5", usage: { input_tokens: 100, output_tokens: 10 } });
      emit({ type: "tool_call", tool_name: "issue_refund", args: { order_id: "A-1", amount: 42.5 } });
      emit({ type: "approval", tool_name: "issue_refund", decision: "ask", status: "approved" } as Event);
      emit({ type: "skill_load", skill: "refunds" } as Event);
      return "done";
    },
    { fixture: false, instrument: false },
  );

describe("vitest matchers", () => {
  it("pass and support .not", async () => {
    const t = await run();
    expect(t).toHaveCalledTool("issue_refund");
    expect(t).toHaveCalledTool("issue_refund", { amount: lte(100) });
    expect(t).not.toHaveCalledTool("issue_refund", { amount: { gt: 100 } });
    expect(t).not.toHaveCalledTool("delete_account");
    expect(t).toHaveModelCalls(1);
    expect(t).not.toHaveModelCalls({ min: 2 });
    expect(t).toBeWithinBudget({ tokens: 200, cost_usd: 0.01 });
    expect(t).not.toBeWithinBudget({ tokens: 100 });
    expect(t).toHaveRequestedApproval("issue_refund");
    expect(t).not.toHaveRequestedApproval("lookup_order");
    expect(t).toHaveLoadedSkill("refunds");
    expect(t).not.toHaveLoadedSkill("admin");
    await expect(t).toMeet({ tools: ["issue_refund"], output: "done" });
    await expect(t).not.toMeet({ tools: ["delete_account"] });
    expect(t.toTrajectory()).toHaveCalledTool("issue_refund");
  });

  it("explain failures", async () => {
    const t = await run();
    expect(() => expect(t).toHaveCalledTool("issue_refund", { amount: { gt: 100 } })).toThrow(
      /expected a call to issue_refund with \{"amount":\{"gt":100\}\}; tools: issue_refund\ncalls to issue_refund: \{"order_id":"A-1","amount":42.5\}/,
    );
    expect(() => expect(t).not.toHaveCalledTool("issue_refund")).toThrow(
      "expected no call to issue_refund; tools: issue_refund",
    );
    expect(() => expect(t).toHaveModelCalls(3)).toThrow("expected exactly 3 model calls; got 1");
    expect(() => expect(t).toBeWithinBudget({ tokens: 100 })).toThrow(
      "budget.tokens: 110 tokens exceeds budget 100 tokens",
    );
    expect(() => expect(t).not.toBeWithinBudget({ tokens: 200 })).toThrow(/expected to exceed the budget/);
    expect(() => expect(t).toHaveRequestedApproval("x")).toThrow("expected an approval for x; approvals: issue_refund");
    expect(() => expect(t).toHaveLoadedSkill("x")).toThrow("expected skill x to load; loaded: refunds");
    await expect(expect(t).toMeet({ model_calls: 2 })).rejects.toThrow(
      "model_calls: expected exactly 2 model calls; got 1",
    );
    await expect(expect(t).not.toMeet({ model_calls: 1 })).rejects.toThrow(/every one passed/);
    expect(() => expect("nope").toHaveModelCalls(1)).toThrow(/expected a Trace/);
  });

  it("gives each test its own fixture path", () => {
    const target = currentTraceFixture();
    expect(target?.id).toBe("vitest-matchers-gives-each-test-its-own-fixture-path");
    expect(target?.path).toMatch(
      /test\/vitest\/__fixtures__\/matchers\.test\/vitest-matchers-gives-each-test-its-own-fixture-path\.fixture\.json$/,
    );
  });

  it("verdictFailure renders failing statuses", () => {
    const base = { id: "v", tags: [], mode: "replay" as const, passes: 0, required: 1, total: 1, runs: [] };
    expect(verdictFailure({ ...base, status: "pass" })).toBeUndefined();
    expect(verdictFailure({ ...base, status: "xfail" })).toBeUndefined();
    expect(
      verdictFailure({ ...base, status: "error", error: { code: "evals.fixture_missing", message: "no fixture" } }),
    ).toBe("evals.fixture_missing: no fixture");
    expect(verdictFailure({ ...base, status: "xpass", reason: "bug #3" })).toBe(
      "expected to fail (bug #3), but it passed",
    );
    const runs = [1, 2].map(() => ({
      passed: false,
      retries: 0,
      recorded: false,
      stats: { tools: [], model_calls: 0, tokens: 0, cost_usd: 0, latency_ms: 0 },
      assertions: [{ name: "output", passed: false, message: "nope" }],
    }));
    expect(verdictFailure({ ...base, status: "fail", total: 2, required: 2, runs })).toBe(
      "0/2 runs passed (need 2)\nrun 1 output: nope\nrun 2 output: nope",
    );
  });
});
