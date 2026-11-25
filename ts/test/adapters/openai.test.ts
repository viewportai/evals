import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { memoryFixtureStore, trace } from "../../src/index.js";
import { wrap } from "../../src/openai/index.js";
import { uninstallReplay } from "../../src/replay/index.js";
import { reply, script, toolCall, turn } from "../../src/testing/index.js";
import { serveScript } from "../../src/testing/targets/server.js";
import { resetRunIndexes } from "../../src/trace/context.js";

const offline = { fixture: false, instrument: false, clock: new FakeClock(), ids: new SequentialIds() } as const;
const tools: ChatCompletionTool[] = [
  { type: "function", function: { name: "lookup_order", parameters: { type: "object", properties: {} } } },
];

async function chatAgent(client: OpenAI, stream: false | "usage" | "no-usage"): Promise<string> {
  const messages: ChatCompletionMessageParam[] = [{ role: "user", content: "Refund A-1001" }];
  for (;;) {
    let message: OpenAI.ChatCompletionMessage;
    if (stream) {
      const s = client.chat.completions.stream({
        model: "gpt-5",
        messages,
        tools,
        ...(stream === "usage" ? { stream_options: { include_usage: true } } : {}),
      });
      message = (await s.finalChatCompletion()).choices[0]?.message as OpenAI.ChatCompletionMessage;
    } else {
      message = (await client.chat.completions.create({ model: "gpt-5", messages, tools })).choices[0]
        ?.message as OpenAI.ChatCompletionMessage;
    }
    messages.push(message);
    if (!message.tool_calls?.length) return message.content ?? "";
    for (const c of message.tool_calls) messages.push({ role: "tool", tool_call_id: c.id, content: '{"total":42.5}' });
  }
}

async function responsesAgent(client: OpenAI, stream: boolean): Promise<string> {
  const input: ResponseInputItem[] = [{ role: "user", content: "Refund A-1001" }];
  for (;;) {
    const r = stream
      ? await client.responses.stream({ model: "gpt-5", input }).finalResponse()
      : await client.responses.create({ model: "gpt-5", input });
    const calls = r.output.flatMap((o) => (o.type === "function_call" ? [o] : []));
    if (!calls.length) return r.output_text;
    for (const c of calls) {
      input.push(c, { type: "function_call_output", call_id: c.call_id, output: '{"total":42.5}' });
    }
  }
}

const twoStep = () =>
  script(
    toolCall("lookup_order", { order_id: "A-1001" }, { usage: { cache_read_tokens: 30 } }),
    reply("Refund R-1001 issued."),
    { model: "gpt-5" },
  );

describe("openai wrap: chat completions", () => {
  for (const stream of [false, "usage"] as const) {
    it(`records calls, usage and tool round trips (${stream || "create"})`, async () => {
      const model = twoStep();
      const t = await trace(() => chatAgent(wrap(model.openai()), stream), offline);
      expect(t.output).toBe("Refund R-1001 issued.");
      expect(t.modelCalls.map((m) => [m.response_id, m.provider, m.finish_reason])).toEqual([
        ["fake_1", "openai", "tool_calls"],
        ["fake_2", "openai", "stop"],
      ]);
      expect(t.modelCalls[0]?.usage).toEqual({ input_tokens: 100, output_tokens: 19, cache_read_tokens: 30 });
      expect(t.toolCalls).toMatchObject([
        { tool_name: "lookup_order", call_id: "call_1_1", args: { order_id: "A-1001" }, result: { total: 42.5 } },
      ]);
      model.assertConsumed();
    });
  }

  it("records a stream without include_usage without usage, and warns once", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarning);
    // Served over HTTP so the fake's own events (which carry usage) are not in this scope.
    const server = await serveScript(twoStep());
    const client = wrap(new OpenAI({ apiKey: "k", baseURL: `${server.url}/v1`, maxRetries: 0 }));
    const t = await trace(() => chatAgent(client, "no-usage"), offline);
    await server.close();
    await new Promise((r) => setTimeout(r, 0));
    process.off("warning", onWarning);
    expect(t.modelCalls[0]?.usage).toBeUndefined();
    expect(warnings.filter((w) => w.includes("include_usage"))).toHaveLength(1);
  });

  it("records parallel tool calls and failed requests", async () => {
    const model = script(turn(toolCall("a", { x: 1 }), toolCall("b", { y: 2 })), reply("done"));
    const client = wrap(model.openai());
    const t = await trace(() => chatAgent(client, false), offline);
    expect(t.toolNames).toEqual(["a", "b"]);
    const events: Array<{ type: string }> = [];
    await trace(() => client.chat.completions.create({ model: "gpt-x", messages: [] }), {
      ...offline,
      sink: (e) => events.push(e),
    }).catch(() => undefined);
    expect(events.filter((e) => e.type === "model_call")).toMatchObject([{ model: "gpt-x", error: {} }]);
  });
});

describe("openai wrap: responses", () => {
  for (const stream of [false, true]) {
    it(`records calls and function_call_output round trips (${stream ? "stream" : "create"})`, async () => {
      const model = twoStep();
      const t = await trace(() => responsesAgent(wrap(model.openai()), stream), offline);
      expect(t.output).toBe("Refund R-1001 issued.");
      expect(t.modelCalls.map((m) => [m.response_id, m.finish_reason, m.usage?.input_tokens])).toEqual([
        ["fake_1", "tool_calls", 100],
        ["fake_2", "completed", 119],
      ]);
      expect(t.toolCalls).toMatchObject([{ tool_name: "lookup_order", call_id: "call_1_1", result: { total: 42.5 } }]);
    });
  }
});

describe("openai record and replay through the real client", () => {
  afterAll(() => uninstallReplay());
  beforeEach(() => resetRunIndexes());

  for (const [name, run] of [
    ["chat stream", (c: OpenAI) => chatAgent(c, "usage")],
    ["responses stream", (c: OpenAI) => responsesAgent(c, true)],
  ] as const) {
    it(`records once, then replays with the server gone (${name})`, async () => {
      const store = memoryFixtureStore();
      const server = await serveScript(twoStep());
      const opts = {
        instrument: false,
        store,
        fixture: `/v/${name}.fixture.json`,
        replay: { hosts: ["127.0.0.1"] },
      } as const;
      const client = () => wrap(new OpenAI({ apiKey: "sk-test", baseURL: `${server.url}/v1`, maxRetries: 0 }));
      const recorded = await trace(() => run(client()), { ...opts, mode: "record" });
      await server.close();
      resetRunIndexes();
      const replayed = await trace(() => run(client()), { ...opts, mode: "replay" });
      expect(replayed.output).toBe("Refund R-1001 issued.");
      expect(replayed.toTrajectory().events.map((e) => e.type)).toEqual(
        recorded.toTrajectory().events.map((e) => e.type),
      );
      expect(JSON.stringify(store.files.get(opts.fixture))).not.toContain("sk-test");
    });
  }
});
