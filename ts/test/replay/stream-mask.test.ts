import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import type { Exchange, WireResponse } from "../../src/replay/index.js";
import { ReplaySession } from "../../src/replay/index.js";

// A key the model streams back in 4-character pieces, as a prompt injection could make it do.
const PIECES = ["sk-p", "roj-", "abcd", "efgh", "ijkl", "mnop", "qrst", "uv"];
const SECRET = PIECES.join("");
const enc = new TextEncoder();
const dec = new TextDecoder();

const sse = (events: Array<[string | undefined, unknown]>): string =>
  events
    .map(
      ([name, data]) =>
        `${name ? `event: ${name}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
    )
    .join("");

function anthropicStream(): string {
  const events: Array<[string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ];
  for (const text of ["key: ", ...PIECES]) {
    events.push([
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    ]);
  }
  events.push(["content_block_stop", { type: "content_block_stop", index: 0 }]);
  events.push([
    "content_block_start",
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "save", input: {} },
    },
  ]);
  for (const partial_json of ['{"note":"', ...PIECES, '"}']) {
    events.push([
      "content_block_delta",
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json } },
    ]);
  }
  events.push(["content_block_stop", { type: "content_block_stop", index: 1 }]);
  events.push([
    "message_delta",
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } },
  ]);
  events.push(["message_stop", { type: "message_stop" }]);
  return sse(events);
}

function chatStream(): string {
  const chunk = (delta: unknown, extra: Record<string, unknown> = {}): [undefined, unknown] => [
    undefined,
    {
      id: "chatcmpl_1",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-x",
      choices: [{ index: 0, delta, finish_reason: null, ...extra }],
    },
  ];
  const events: Array<[undefined, unknown]> = [chunk({ role: "assistant", content: "" })];
  for (const content of ["key: ", ...PIECES]) {
    events.push(chunk({ content }, { logprobs: { content: [{ token: content, logprob: -0.1, top_logprobs: [] }] } }));
  }
  events.push(
    chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "save", arguments: "" } }] }),
  );
  for (const args of ['{"note":"', ...PIECES, '"}']) {
    events.push(chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] }));
  }
  events.push(chunk({}, { finish_reason: "tool_calls" }));
  events.push([undefined, "[DONE]"]);
  return sse(events);
}

function responsesStream(): string {
  const events: Array<[string, unknown]> = [];
  for (const delta of ["key: ", ...PIECES]) {
    events.push([
      "response.output_text.delta",
      {
        type: "response.output_text.delta",
        sequence_number: events.length,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta,
        logprobs: [{ token: delta, logprob: -0.1, top_logprobs: [] }],
      },
    ]);
  }
  for (const delta of ['{"note":"', ...PIECES, '"}']) {
    events.push([
      "response.function_call_arguments.delta",
      {
        type: "response.function_call_arguments.delta",
        sequence_number: events.length,
        item_id: "fc_1",
        output_index: 1,
        delta,
      },
    ]);
  }
  return sse(events);
}

/** A fetch that routes every request through `session`, with `body` as the provider's streamed answer. */
function fetchThrough(session: ReplaySession, body: string): typeof fetch {
  const upstream = async (): Promise<WireResponse> => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: enc.encode(body),
  });
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const served = await session.handle(
      { method: init?.method ?? "POST", url, body: enc.encode(String(init?.body ?? "")) },
      upstream,
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of served.chunks) controller.enqueue(c);
        controller.close();
      },
    });
    return new Response(stream, { status: served.status, headers: served.headers });
  }) as typeof fetch;
}

/** Every string the stored stream would hand an SDK, joined: what someone reading the fixture can reassemble. */
function storedText(exchanges: readonly Exchange[]): string {
  return exchanges
    .flatMap((e) => e.response.events ?? [])
    .map((e) => e.data ?? "")
    .join("");
}

function joinedDeltas(exchanges: readonly Exchange[]): string {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const e of exchanges.flatMap((x) => x.response.events ?? [])) {
    try {
      walk(JSON.parse(e.data ?? ""));
    } catch {
      // [DONE]
    }
  }
  return out.join("");
}

function expectNoSecret(exchanges: readonly Exchange[]): void {
  expect(exchanges).toHaveLength(1);
  const text = storedText(exchanges);
  expect(text).toContain("[REDACTED]");
  expect(text).not.toContain(SECRET);
  expect(joinedDeltas(exchanges)).not.toContain(SECRET);
  // No piece of the key survives anywhere in the stored stream.
  for (const piece of PIECES.slice(1, -1)) expect(text).not.toContain(piece);
}

describe("streamed secrets are masked across deltas", () => {
  it("anthropic: messages.stream records the live key, stores it masked, and replays a valid stream", async () => {
    const body = anthropicStream();
    const run = async (session: ReplaySession) => {
      const client = new Anthropic({
        apiKey: "x",
        baseURL: "https://api.anthropic.com",
        fetch: fetchThrough(session, body),
      });
      return client.messages
        .stream({ model: "claude-sonnet-4-6", max_tokens: 100, messages: [{ role: "user", content: "hi" }] })
        .finalMessage();
    };
    const recorder = new ReplaySession({ mode: "record" });
    const live = await run(recorder);
    expect(live.content[0]).toMatchObject({ type: "text", text: `key: ${SECRET}` });
    expectNoSecret(recorder.exchanges);

    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const replayed = await run(player);
    expect(replayed.content).toMatchObject([
      { type: "text", text: "key: [REDACTED]" },
      { type: "tool_use", name: "save", input: { note: "[REDACTED]" } },
    ]);
    player.assertConsumed();
  });

  it("openai chat: chat.completions.stream replays merged content and tool arguments", async () => {
    const body = chatStream();
    const run = async (session: ReplaySession) => {
      const client = new OpenAI({
        apiKey: "x",
        baseURL: "https://api.openai.com/v1",
        fetch: fetchThrough(session, body),
      });
      return client.chat.completions
        .stream({ model: "gpt-x", messages: [{ role: "user", content: "hi" }] })
        .finalChatCompletion();
    };
    const recorder = new ReplaySession({ mode: "record" });
    const live = await run(recorder);
    expect(live.choices[0]?.message.content).toBe(`key: ${SECRET}`);
    expectNoSecret(recorder.exchanges);

    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const replayed = await run(player);
    const message = replayed.choices[0]?.message;
    expect(message?.content).toBe("key: [REDACTED]");
    expect(message?.tool_calls?.[0]).toMatchObject({ function: { name: "save", arguments: '{"note":"[REDACTED]"}' } });
  });

  it("openai responses: a raw stream replays merged deltas with no logprob copies", async () => {
    const body = responsesStream();
    const run = async (session: ReplaySession) => {
      const client = new OpenAI({
        apiKey: "x",
        baseURL: "https://api.openai.com/v1",
        fetch: fetchThrough(session, body),
      });
      const stream = await client.responses.create({ model: "gpt-x", input: "hi", stream: true });
      let text = "";
      let args = "";
      for await (const event of stream) {
        if (event.type === "response.output_text.delta") text += event.delta;
        if (event.type === "response.function_call_arguments.delta") args += event.delta;
      }
      return { text, args };
    };
    const recorder = new ReplaySession({ mode: "record" });
    expect(await run(recorder)).toEqual({ text: `key: ${SECRET}`, args: `{"note":"${SECRET}"}` });
    expectNoSecret(recorder.exchanges);

    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    expect(await run(player)).toEqual({ text: "key: [REDACTED]", args: '{"note":"[REDACTED]"}' });
  });

  it("leaves a stream with no secret byte for byte as recorded", () => {
    const recorded = new ReplaySession({ mode: "record" });
    return recorded
      .handle(
        { method: "POST", url: new URL("https://api.anthropic.com/v1/messages"), body: enc.encode("{}") },
        async () => ({
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: enc.encode(
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
          ),
        }),
      )
      .then((served) => {
        expect(dec.decode(served.chunks[0])).toContain('"text":"Hel"');
        expect(recorded.exchanges[0]?.response.events).toEqual([
          {
            event: "content_block_delta",
            data: '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
          },
        ]);
      });
  });
});
