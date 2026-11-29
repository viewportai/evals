import Anthropic from "@anthropic-ai/sdk";
import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { wrap } from "../../src/anthropic/index.js";
import { memoryFixtureStore, trace } from "../../src/index.js";
import { uninstallReplay } from "../../src/replay/index.js";
import { reply, script, toolCall, turn } from "../../src/testing/index.js";
import { serveScript } from "../../src/testing/targets/server.js";
import { resetRunIndexes } from "../../src/trace/context.js";

const offline = { fixture: false, instrument: false, clock: new FakeClock(), ids: new SequentialIds() } as const;

const tools: Anthropic.Tool[] = [
  { name: "lookup_order", description: "Look up an order", input_schema: { type: "object", properties: {} } },
];

/** A two-step tool loop on the raw Messages API. */
async function agent(client: Anthropic, stream: boolean): Promise<string> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: "Refund A-1001" }];
  for (;;) {
    const msg = stream
      ? await client.messages.stream({ model: "claude-sonnet-4-6", max_tokens: 100, messages, tools }).finalMessage()
      : await client.messages.create({ model: "claude-sonnet-4-6", max_tokens: 100, messages, tools });
    messages.push({ role: "assistant", content: msg.content });
    const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (!uses.length) return msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    messages.push({
      role: "user",
      content: uses.map((u) => ({
        type: "tool_result" as const,
        tool_use_id: u.id,
        content: JSON.stringify({ total: 42.5 }),
        ...(u.name === "fails" ? { is_error: true } : {}),
      })),
    });
  }
}

const twoStep = () =>
  script(
    toolCall("lookup_order", { order_id: "A-1001" }, { usage: { cache_read_tokens: 40, cache_write_tokens: 10 } }),
    reply("Refund R-1001 issued."),
    { model: "claude-sonnet-4-6" },
  );

describe("anthropic wrap", () => {
  for (const stream of [false, true]) {
    it(`records model calls and tool round trips (${stream ? "stream" : "create"})`, async () => {
      const model = twoStep();
      const client = wrap(model.anthropic());
      const t = await trace(() => agent(client, stream), offline);
      expect(t.output).toBe("Refund R-1001 issued.");
      expect(t.modelCalls.map((m) => [m.response_id, m.provider, m.finish_reason])).toEqual([
        ["fake_1", "anthropic", "tool_use"],
        ["fake_2", "anthropic", "end_turn"],
      ]);
      // input_tokens includes cache reads and writes (trajectory/v1); fake events are deduped away.
      expect(t.modelCalls[0]?.usage).toMatchObject({
        input_tokens: 100,
        cache_read_tokens: 40,
        cache_write_tokens: 10,
      });
      expect(t.toolCalls).toMatchObject([
        { tool_name: "lookup_order", call_id: "call_1_1", args: { order_id: "A-1001" }, result: { total: 42.5 } },
      ]);
      expect(t.called("lookup_order", { order_id: "A-1001" })).toBe(true);
      model.assertConsumed();
    });
  }

  it("keeps APIPromise helpers and is idempotent", async () => {
    const model = script(reply("hi"));
    const client = wrap(wrap(model.anthropic()));
    const t = await trace(async () => {
      const { data, response } = await client.messages
        .create({ model: "m", max_tokens: 5, messages: [{ role: "user", content: "x" }] })
        .withResponse();
      expect(response.status).toBe(200);
      return data.id;
    }, offline);
    expect(t.output).toBe("fake_1");
    expect(t.modelCalls).toHaveLength(1);
  });

  it("records failed tool results and failed requests", async () => {
    const model = script(toolCall("fails"), reply("sorry"));
    const client = wrap(model.anthropic());
    const t = await trace(() => agent(client, false), offline);
    expect(t.toolCalls[0]?.error).toEqual({ type: "ToolError", message: '{"total":42.5}' });
    const failing = await trace(
      () => client.messages.create({ model: "m", max_tokens: 5, messages: [{ role: "user", content: "x" }] }),
      offline,
    ).catch((e: unknown) => e);
    expect(String(failing)).toMatch(/script exhausted/);
  });

  it("records a failed request as a model_call with an error", async () => {
    const client = wrap(script({ model: "m" }).anthropic());
    let events: unknown[] = [];
    await trace(
      () => client.messages.create({ model: "claude-x", max_tokens: 5, messages: [{ role: "user", content: "x" }] }),
      { ...offline, sink: { emit: (e) => events.push(e) } },
    ).catch(() => undefined);
    events = events.filter((e) => (e as { type: string }).type === "model_call");
    expect(events).toMatchObject([{ model: "claude-x", provider: "anthropic", error: { type: "BadRequestError" } }]);
  });

  it("captures a raw stream and parallel tool calls", async () => {
    const model = script(turn(toolCall("a", { x: 1 }), toolCall("b", { y: 2 })), reply("done"));
    const client = wrap(model.anthropic());
    const t = await trace(async () => {
      const s = await client.messages.create({ model: "m", max_tokens: 5, messages: [], stream: true });
      const types: string[] = [];
      for await (const e of s) types.push(e.type);
      return types;
    }, offline);
    expect(t.output).toContain("message_stop");
    expect(t.modelCalls[0]).toMatchObject({
      response_id: "fake_1",
      finish_reason: "tool_use",
      usage: { output_tokens: 20 },
    });
  });
});

describe("anthropic record and replay through the real client", () => {
  afterAll(() => uninstallReplay());
  beforeEach(() => resetRunIndexes());

  for (const stream of [false, true]) {
    it(`records once, then replays with the server gone (${stream ? "stream" : "create"})`, async () => {
      const store = memoryFixtureStore();
      const server = await serveScript(twoStep());
      const opts = {
        instrument: false,
        store,
        fixture: `/v/anthropic-${stream}.fixture.json`,
        replay: { hosts: ["127.0.0.1"] },
      } as const;
      const live = new Anthropic({ apiKey: "k", baseURL: server.url, maxRetries: 0 });
      const recorded = await trace(() => agent(wrap(live), stream), { ...opts, mode: "record" });
      await server.close();
      resetRunIndexes();
      const replayed = await trace(
        () => agent(wrap(new Anthropic({ apiKey: "k", baseURL: server.url, maxRetries: 0 })), stream),
        {
          ...opts,
          mode: "replay",
        },
      );
      expect(replayed.output).toBe(recorded.output);
      expect(replayed.toolNames).toEqual(["lookup_order"]);
      expect(replayed.modelCalls.map((m) => m.usage)).toEqual(recorded.modelCalls.map((m) => m.usage));
      const fixture = store.files.get(opts.fixture);
      expect(fixture?.runs[0]?.exchanges).toHaveLength(2);
      expect(JSON.stringify(fixture)).not.toContain('"k"');
    });
  }
});

describe("serveScript", () => {
  it("answers only a loopback Host naming its port, like the replay proxy (DNS rebinding)", async () => {
    const { request } = await import("node:http");
    const server = await serveScript(twoStep());
    const { port } = new URL(server.url);
    const status = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: "/v1/messages",
            method: "POST",
            headers: { host, "content-type": "application/json" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 10, messages: [] }));
      });
    try {
      expect(await status(`evil.example:${port}`)).toBe(403);
      expect(await status("127.0.0.1:1")).toBe(403);
      expect(await status(`localhost:${port}`)).toBe(200);
      expect(await status(`127.0.0.1:${port}`)).toBe(200);
    } finally {
      await server.close();
    }
  });
});
