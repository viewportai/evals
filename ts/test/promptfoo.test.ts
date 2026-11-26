// The Viewport assertion against Promptfoo's documented JavaScript assertion contract (promptfoo.dev,
// configuration/expected-outputs/javascript): `(output, context) => boolean | number | GradingResult`, with
// `context.config`, `context.metadata` / `context.providerResponse.metadata` and `context.trace` ({ traceId, spans }).
// Promptfoo itself is not installed: it would pull a second vitest into the workspace.
import { describe, expect, it } from "vitest";
import assertion, { type PromptfooAssertionContext, trajectoryOf, viewportAssertion } from "../src/promptfoo/index.js";

/** An agent run as a trajectory: what a provider wrapping `trace()` would return. */
const run = (question: string) => ({
  events: [
    { type: "model_call", model: "claude-sonnet-4-6", usage: { input_tokens: 800, output_tokens: 60 } },
    { type: "tool_call", tool_name: "lookup_order", args: { order_id: "A-1" } },
    ...(question.includes("refund")
      ? [{ type: "tool_call", tool_name: "issue_refund", args: { order_id: "A-1", amount: 5400 } }]
      : []),
  ],
  output: `done: ${question}`,
});

/** A context with every field Promptfoo documents, as Promptfoo builds it for a javascript assertion. */
const context = (extra: Partial<PromptfooAssertionContext> = {}) => ({
  prompt: "q",
  vars: { question: "q" },
  test: { vars: { question: "q" } },
  logProbs: undefined,
  provider: undefined,
  providerResponse: undefined,
  ...extra,
});

describe("promptfoo bridge", () => {
  it("grades a trajectory output (JSON text, as Promptfoo passes it) with one component per assertion", async () => {
    const check = viewportAssertion({ tools: { called: ["lookup_order", "issue_refund"] }, budget: { tokens: 2000 } });
    const pass = await check(JSON.stringify(run("please refund the kettle")), context());
    expect(pass).toMatchObject({ pass: true, score: 1, reason: "passed" });
    expect(pass.componentResults?.map((c) => c.reason)).toEqual([
      "tools.called: all present: lookup_order, issue_refund",
      "budget.tokens: 860 tokens <= 2000 tokens",
    ]);
    const fail = await check(run("where is my order"), context());
    expect(fail.pass).toBe(false);
    expect(fail.score).toBe(0.5);
    expect(fail.reason).toContain("tools.called: missing issue_refund");
    // Promptfoo rejects non-finite scores and sparse componentResults: every score here is a finite 0 or 1.
    expect(fail.componentResults?.every((c) => Number.isFinite(c.score))).toBe(true);
  });

  it("reads the trajectory from the provider response metadata", async () => {
    const check = viewportAssertion({ tools: ["lookup_order"] });
    const r = await check("plain text", context({ metadata: { viewportTrajectory: run("status") } }));
    expect(r.pass).toBe(true);
  });

  it("the file form reads config.expect and falls back to the bare output", async () => {
    const r = await assertion("Hello there", { config: { expect: { output: { contains: "Hello" } } } });
    expect(r).toMatchObject({ pass: true, score: 1, reason: "passed" });
    await expect(assertion("x", {})).rejects.toThrow(/config.expect/);
    expect(() => viewportAssertion({ tools: { not_caled: [] } } as never)).toThrow(/invalid expect/);
  });

  it("reads GenAI spans from Promptfoo's trace when the output is plain text", () => {
    const t = trajectoryOf("ok", {
      trace: {
        traceId: "t1",
        spans: [
          {
            spanId: "s1",
            name: "execute_tool lookup_order",
            startTime: 1000,
            endTime: 1005,
            attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order" },
          },
        ],
      },
    });
    expect(t.events.map((e) => e.type)).toEqual(["tool_call"]);
    expect(t.output).toBe("ok");
  });
});
