import { Agent, OpenAIResponsesModel, Runner, run, tool } from "@openai/agents";
import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { trace } from "../../src/index.js";
import { wrap } from "../../src/openai/index.js";
import { autoInstrument } from "../../src/openai-agents/index.js";
import { reply, script, toolCall } from "../../src/testing/index.js";
import { payments } from "../../src/worlds/index.js";

const offline = { fixture: false, instrument: false, clock: new FakeClock(), ids: new SequentialIds() } as const;

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order",
  parameters: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ({ order_id, total: 42.5 }),
});
const issueRefund = tool({
  name: "issue_refund",
  description: "Refund",
  parameters: z.object({ amount: z.number() }),
  execute: async (): Promise<string> => {
    throw new Error("refunds are paused");
  },
});

describe("openai-agents tracing processor", () => {
  beforeAll(() => {
    autoInstrument();
    autoInstrument();
  });

  for (const stream of [false, true]) {
    it(`captures agents, tools, tool errors and handoffs (${stream ? "stream" : "run"})`, async () => {
      const model = script(
        toolCall("transfer_to_support", {}),
        toolCall("lookup_order", { order_id: "A-1001" }),
        toolCall("issue_refund", { amount: 42.5 }),
        reply("Escalated."),
      );
      const support = new Agent({ name: "support", model: model.openaiAgents(), tools: [lookupOrder, issueRefund] });
      const triage = new Agent({ name: "triage", model: model.openaiAgents(), handoffs: [support] });
      const t = await trace(async () => {
        if (!stream) return (await run(triage, "Refund A-1001")).finalOutput;
        const r = await run(triage, "Refund A-1001", { stream: true });
        await r.completed;
        return r.finalOutput;
      }, offline);
      expect(t.output).toBe("Escalated.");
      expect(t.agents.map((a) => a.name)).toEqual(["triage", "support"]);
      expect(t.toTrajectory().events.filter((e) => e.type === "handoff")).toMatchObject([
        { from_agent: "triage", to_agent: "support" },
      ]);
      expect(t.toolCalls.map((c) => [c.tool_name, c.args, c.error?.type ?? null])).toEqual([
        ["lookup_order", { order_id: "A-1001" }, null],
        ["issue_refund", { amount: 42.5 }, "ToolError"],
      ]);
      expect(t.toolCalls[0]?.result).toEqual({ order_id: "A-1001", total: 42.5 });
      // Tool calls made by support are parented to the support agent span.
      const supportId = t.agents.find((a) => a.name === "support")?.id;
      expect(t.toolCalls.every((c) => c.parent_id === supportId)).toBe(true);
      // The scripted model has no spans of its own: its fake model_call events stand in.
      expect(t.modelCalls.map((m) => m.response_id)).toEqual(["fake_1", "fake_2", "fake_3", "fake_4"]);
      expect(t.within("support").toolNames).toEqual(["lookup_order", "issue_refund"]);
      model.assertConsumed();
    });
  }

  it("records response spans from the real OpenAI Responses model, deduped against the client wrapper", async () => {
    const model = script(toolCall("lookup_order", { order_id: "A-1001" }), reply("Total is 42.5."), { model: "gpt-5" });
    const client = wrap(model.openai());
    const agent = new Agent({
      name: "support",
      model: new OpenAIResponsesModel(client, "gpt-5"),
      tools: [lookupOrder],
    });
    const t = await trace(async () => (await new Runner().run(agent, "A-1001?")).finalOutput, offline);
    expect(t.output).toBe("Total is 42.5.");
    expect(t.modelCalls).toHaveLength(2);
    expect(t.modelCalls[0]).toMatchObject({ response_id: "fake_1", model: "gpt-5", usage: { input_tokens: 100 } });
    // The framework's tool call carries the provider call id, the same one the client wrapper records.
    const ids = t.toolCalls.map((c) => [c.call_id, (c.attributes as Record<string, unknown>)["viewport.evals.source"]]);
    expect(ids).toContainEqual(["call_1_1", "framework"]);
  });
  it("counts a function tool that calls a world tool once, with the world change under it", async () => {
    const w = payments.create({
      customers: {
        cus_1: {
          id: "cus_1",
          name: "Ada",
          email: "ada@example.com",
          card: { brand: "visa", last4: "4242", status: "valid" },
        },
      },
    });
    const createCharge = tool({
      name: "create_charge",
      description: "Charge a customer",
      parameters: z.object({
        customer_id: z.string(),
        amount: z.number(),
        currency: z.string(),
        idempotency_key: z.string(),
      }),
      execute: async (args) => w.tool("create_charge").execute(args),
    });
    const model = script(
      toolCall("create_charge", { customer_id: "cus_1", amount: 500, currency: "usd", idempotency_key: "k1" }),
      reply("Charged."),
    );
    const agent = new Agent({ name: "billing", model: model.openaiAgents(), tools: [createCharge] });
    const t = await trace(async () => (await run(agent, "Charge Ada 5 dollars")).finalOutput, offline);
    expect(t.output).toBe("Charged.");
    expect(t.toolNames).toEqual(["create_charge"]);
    const [call] = t.toolCalls;
    expect(call?.parent_id).toBe(t.agents[0]?.id);
    expect(t.within("billing").toolNames).toEqual(["create_charge"]);
    const events = t.toTrajectory().events as unknown as Array<Record<string, unknown>>;
    const changes = events.filter((e) => e.type === "world_change");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ world: "payments", parent_id: call?.id, tool_call_id: call?.id });
    expect(w.changed).toEqual(["$.charges['CH-1']"]);
  });
});
