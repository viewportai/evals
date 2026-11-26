// LangGraph replay: a production Langfuse trace becomes a regression test with one command. The new version of the
// agent runs against the trace's real tool responses, and the test asserts the behavior diff against production.
// Python counterpart: examples/python/langgraph-replay/main.py
import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool as langchainTool } from "@langchain/core/tools";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { defineTool, importTraces, stubTools, type Tool, ToolServer, trace, withToolServer } from "@viewportai/evals";
import { viewportCallbacks } from "@viewportai/evals/langgraph";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { describeCases } from "@viewportai/evals/vitest/cases";
import { expect, test } from "vitest";

// #region tools
// The real tools call production systems that tests cannot reach. `stubTools` lets a `replay: { tools: recorded }`
// run serve them from the imported trace instead; outside such a run they execute as usual.
const unreachable = (system: string) => {
  throw new Error(`${system} is not reachable outside production`);
};

export const tools = stubTools([
  defineTool({
    name: "lookup_order",
    description: "Look up an order: its items, total and refunds. Amounts are in cents.",
    input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    execute: async () => unreachable("orders-api"),
  }),
  defineTool({
    name: "issue_refund",
    description: "Refund part or all of an order to the original card. amount is in cents.",
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "integer" }, reason: { type: "string" } },
      required: ["order_id", "amount", "reason"],
    },
    execute: async () => unreachable("payments-api"),
  }),
] as const);
// #endregion tools

// #region agent
/** A core Tool as a LangChain tool, so LangGraph's ToolNode runs it through core's recording (and the stubs). */
const forLangGraph = (t: Tool) =>
  langchainTool(
    async (args: Record<string, unknown>, config?: { toolCall?: { id?: string } }) =>
      JSON.stringify(await t.execute(args, config?.toolCall?.id ? { callId: config.toolCall.id } : {})),
    { name: t.name, description: t.description ?? "", schema: t.input_schema as Record<string, unknown> },
  );

/** The support agent: a LangGraph ReAct graph over the two tools. */
export function supportAgent(llm: BaseChatModel) {
  const graph = createReactAgent({ llm, tools: tools.map(forLangGraph), name: "support" });
  return async (prompt: string): Promise<string> => {
    const { messages } = await graph.invoke(
      { messages: [{ role: "user", content: prompt }] },
      { callbacks: [viewportCallbacks()] },
    );
    return String(messages.at(-1)?.content);
  };
}

/** The new version of the agent: same plan, a shorter answer. In your project this is a recorded real model. */
export const newVersion = () =>
  script(
    toolCall("lookup_order", { order_id: "LT-4810" }),
    toolCall("issue_refund", { order_id: "LT-4810", amount: 5400, reason: "Kettle arrived cracked" }),
    reply("Refunded $54.00 for the cracked kettle (RE-1)."),
    { model: "claude-sonnet-4-6" },
  );

/** A prompt change that skipped the lookup and refunded the whole order: the regression to catch. */
export const regressedVersion = () =>
  script(
    toolCall("issue_refund", { order_id: "LT-4810", amount: 8600, reason: "Damaged order" }),
    reply("I refunded your whole order."),
    { model: "claude-sonnet-4-6" },
  );
// #endregion agent

// #region import
// One command turned the production trace into this test (run it from this directory):
//
//   npx @viewportai/evals import langfuse-export.json --case refund-from-prod --tag golden
//   npx @viewportai/evals run --mode rescore --accept    # fill the ~ placeholders from the trace, then review
//
// It wrote evals/refund-from-prod.yaml (prompt, replay: { tools: recorded }, expect.baseline) and its fixture,
// whose run is the trace (source: imported). Online, `import langfuse:<trace id>` fetches it with your keys.
// #endregion import

// #region yaml
// The imported case runs the new version: tool calls are served from the trace, and expect.baseline checks the
// behavior diff against production (same tools and arguments, cost within 20%).
describeCases("evals/*.yaml", {
  cwd: import.meta.dirname,
  mode: "live",
  config: { agent: (input) => supportAgent(newVersion().langgraph())(input.prompt) },
});
// #endregion yaml

// #region diff
test("t.diff(baseline) catches a regression against production", async () => {
  const [prod] = await importTraces("langfuse-export.json", { cwd: import.meta.dirname });
  const baseline = prod?.trajectory ?? { events: [] };
  const server = new ToolServer(baseline); // serve tool calls from the trace; anything else fails the call
  const model = regressedVersion();

  const t = await trace(() =>
    withToolServer(server, () => supportAgent(model.langgraph())("My kettle arrived cracked.")),
  );

  const d = t.diff(baseline);
  expect(d.steps.map((s) => [s.op, s.tool])).toEqual([
    ["removed", "lookup_order"],
    ["changed", "issue_refund"],
  ]);
  expect(d.steps[1]?.args).toEqual([
    { op: "replace", path: "$.amount", before: 5400, after: 8600 },
    { op: "replace", path: "$.reason", before: "Kettle arrived cracked", after: "Damaged order" },
  ]);
  // The full refund was never in production, so the stub refused it instead of reaching payments.
  expect(server.misses.map((m) => m.tool_name)).toEqual(["issue_refund"]);
  model.assertConsumed();
});
// #endregion diff
