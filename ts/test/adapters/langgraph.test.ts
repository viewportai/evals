import { tool } from "@langchain/core/tools";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { createReactAgent, ToolNode } from "@langchain/langgraph/prebuilt";
import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { trace } from "../../src/index.js";
import { autoInstrument, viewportCallbacks } from "../../src/langgraph/index.js";
import { reply, script, toolCall, toolError, turn } from "../../src/testing/index.js";

const offline = { fixture: false, instrument: false, clock: new FakeClock(), ids: new SequentialIds() } as const;

const lookupOrder = tool(async ({ order_id }) => JSON.stringify({ order_id, total: 42.5 }), {
  name: "lookup_order",
  description: "Look up an order",
  schema: z.object({ order_id: z.string() }),
});
const issueRefund = tool(
  async (): Promise<string> => {
    throw new Error("refunds are paused");
  },
  { name: "issue_refund", description: "Refund", schema: z.object({ amount: z.number() }) },
);

const lastText = (r: { messages: Array<{ content: unknown }> }) => String(r.messages[r.messages.length - 1]?.content);

describe("langgraph callback capture", () => {
  beforeAll(() => {
    autoInstrument();
    autoInstrument();
  });

  it("captures a ReAct agent: model calls, tools, a failing tool, parallel calls", async () => {
    const model = script(
      turn(toolCall("lookup_order", { order_id: "A-1001" }), toolCall("issue_refund", { amount: 42.5 })),
      reply("Escalated."),
      { model: "fake-model" },
    );
    const agent = createReactAgent({ llm: model.langgraph(), tools: [lookupOrder, issueRefund], name: "support" });
    const t = await trace(
      async () => lastText(await agent.invoke({ messages: [{ role: "user", content: "Refund A-1001" }] })),
      offline,
    );
    expect(t.output).toBe("Escalated.");
    expect(t.agents.map((a) => a.name)).toEqual(["support"]);
    expect(t.modelCalls.map((m) => [m.response_id, m.finish_reason, m.usage?.input_tokens])).toEqual([
      ["fake_1", "tool_calls", 100],
      ["fake_2", "stop", 131],
    ]);
    expect(t.toolCalls.map((c) => [c.tool_name, c.call_id, c.error?.type ?? null]).sort()).toEqual([
      ["issue_refund", "call_1_2", "Error"],
      ["lookup_order", "call_1_1", null],
    ]);
    expect(t.calls("lookup_order")[0]?.result).toEqual({ order_id: "A-1001", total: 42.5 });
    const supportId = t.agents[0]?.id;
    expect([...t.modelCalls, ...t.toolCalls].every((e) => e.parent_id === supportId)).toBe(true);
    model.assertConsumed();
  });

  it("captures a hand-built StateGraph, nested as a subgraph, and invalid tool calls", async () => {
    const model = script(toolError("lookup_order", "{oops"));
    const llm = model.langgraph().bindTools?.([lookupOrder]);
    const inner = new StateGraph(MessagesAnnotation)
      .addNode("llm", async (s) => ({ messages: [await llm!.invoke(s.messages)] }))
      .addNode("tools", new ToolNode([lookupOrder]))
      .addEdge(START, "llm")
      .addConditionalEdges("llm", (s) =>
        (s.messages.at(-1) as { tool_calls?: unknown[] }).tool_calls?.length ? "tools" : END,
      )
      .addEdge("tools", "llm")
      .compile({ name: "billing" });
    const outer = new StateGraph(MessagesAnnotation)
      .addNode("billing", inner)
      .addEdge(START, "billing")
      .compile({ name: "triage" });
    const t = await trace(
      async () => lastText(await outer.invoke({ messages: [{ role: "user", content: "A-1001" }] })),
      offline,
    );
    expect(t.output).toBe("");
    expect(t.agents.map((a) => a.name).sort()).toEqual(["billing", "triage"]);
    expect(t.toolCalls).toMatchObject([{ tool_name: "lookup_order", error: { type: "invalid_tool_call" } }]);
    expect(t.within("billing").modelCalls).toHaveLength(1);
    model.assertConsumed();
  });

  it("works with explicit callbacks and no global hook", async () => {
    const model = script(reply("hi"));
    const t = await trace(
      async () => (await model.langgraph().invoke("hello", { callbacks: [viewportCallbacks()] })).content,
      offline,
    );
    expect(t.output).toBe("hi");
    expect(t.modelCalls).toHaveLength(1);
  });
});
