import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import { generateText, jsonSchema, stepCountIs, streamText, tool, wrapLanguageModel } from "ai";
import { beforeAll, describe, expect, it } from "vitest";
import { autoInstrument, captureMiddleware } from "../../src/ai-sdk/index.js";
import { trace } from "../../src/index.js";
import { reply, script, toolCall, toolError } from "../../src/testing/index.js";

const offline = { fixture: false, instrument: false, clock: new FakeClock(), ids: new SequentialIds() } as const;

const tools = {
  lookup_order: tool({
    description: "Look up an order",
    inputSchema: jsonSchema<{ order_id: string }>({ type: "object", properties: { order_id: { type: "string" } } }),
    execute: async ({ order_id }) => ({ order_id, total: 42.5 }),
  }),
  issue_refund: tool({
    description: "Refund",
    inputSchema: jsonSchema<{ amount: number }>({ type: "object", properties: { amount: { type: "number" } } }),
    execute: async (): Promise<{ refund_id: string }> => {
      throw new Error("refunds are paused");
    },
  }),
};

const refundScript = () =>
  script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { amount: 42.5 }),
    reply("Escalated."),
    {
      model: "fake-model",
    },
  );

describe("ai-sdk telemetry (AI SDK 7)", () => {
  beforeAll(() => {
    autoInstrument();
    autoInstrument(); // idempotent
  });

  for (const mode of ["generateText", "streamText"] as const) {
    it(`captures model calls, tool results and tool errors (${mode})`, async () => {
      const model = refundScript();
      const run = async () => {
        const args = { model: model.aiSdk(), tools, prompt: "Refund A-1001", stopWhen: stepCountIs(5) };
        if (mode === "generateText") return (await generateText(args)).text;
        return await streamText(args).text;
      };
      const t = await trace(run, offline);
      expect(t.output).toBe("Escalated.");
      // Framework events replace the fake's own (same response id), keeping the framework's view.
      expect(t.modelCalls.map((m) => [m.response_id, m.provider, m.finish_reason])).toEqual([
        ["fake_1", "fake", "tool-calls"],
        ["fake_2", "fake", "tool-calls"],
        ["fake_3", "fake", "stop"],
      ]);
      expect(t.modelCalls[0]?.usage).toMatchObject({ input_tokens: 100 });
      expect(t.toolCalls.map((c) => [c.tool_name, c.call_id, c.result ?? null, c.error?.message ?? null])).toEqual([
        ["lookup_order", "call_1_1", { order_id: "A-1001", total: 42.5 }, null],
        ["issue_refund", "call_2_1", null, "refunds are paused"],
      ]);
      model.assertConsumed();
    });
  }

  it("records a call the SDK rejected before execution as invalid_tool_call", async () => {
    const model = script(toolError("lookup_order", "{oops"), reply("sorry"));
    const t = await trace(
      async () => (await generateText({ model: model.aiSdk(), tools, prompt: "x", stopWhen: stepCountIs(3) })).text,
      offline,
    );
    expect(t.toolCalls).toMatchObject([{ tool_name: "lookup_order", error: { type: "invalid_tool_call" } }]);
  });
});

describe("ai-sdk captureMiddleware (AI SDK 6 path)", () => {
  it("records model calls for generate and stream through wrapLanguageModel", async () => {
    const model = script(reply("hi"), reply("there"));
    const wrapped = wrapLanguageModel({ model: model.aiSdk(), middleware: captureMiddleware() });
    const t = await trace(async () => {
      const a = (await generateText({ model: wrapped, prompt: "x", telemetry: { isEnabled: false } })).text;
      const b = await streamText({ model: wrapped, prompt: "y", telemetry: { isEnabled: false } }).text;
      return a + b;
    }, offline);
    expect(t.output).toBe("hithere");
    expect(t.modelCalls.map((m) => [m.response_id, m.finish_reason, m.usage?.output_tokens])).toEqual([
      ["fake_1", "stop", 6],
      ["fake_2", "stop", 7],
    ]);
  });
});
