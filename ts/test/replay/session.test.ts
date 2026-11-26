import { describe, expect, it } from "vitest";
import { diffJson, formatPath } from "../../src/replay/diff.js";
import type { Exchange, ServedResponse, WireRequest, WireResponse } from "../../src/replay/index.js";
import { ReplayMissError, ReplaySession, ReplayUnusedError } from "../../src/replay/index.js";
import { formatSseEvent, parseSse } from "../../src/replay/sse.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const CHAT = new URL("https://api.openai.com/v1/chat/completions");

const req = (body: unknown, url = CHAT): WireRequest => ({
  method: "POST",
  url,
  body: enc.encode(JSON.stringify(body)),
});

/** A scripted provider: answers `{ n }` with a call counter, or whatever `respond` returns. */
function provider(respond?: (r: WireRequest, n: number) => WireResponse) {
  let n = 0;
  const calls: WireRequest[] = [];
  const upstream = async (r: WireRequest): Promise<WireResponse> => {
    n++;
    calls.push(r);
    return (
      respond?.(r, n) ?? {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "s=1", "x-request-id": `r${n}` },
        body: enc.encode(JSON.stringify({ n })),
      }
    );
  };
  return { upstream, calls };
}

const text = (s: ServedResponse): string => s.chunks.map((c) => dec.decode(c)).join("");
const never = async (): Promise<WireResponse> => {
  throw new Error("upstream must not be called");
};

const messages = (content: string) => ({ model: "gpt-x", messages: [{ role: "user", content }] });

describe("ReplaySession", () => {
  it("records, then replays the identical response without calling the provider", async () => {
    const live = provider();
    const recorder = new ReplaySession({ mode: "record" });
    const first = await recorder.handle(req(messages("hi")), live.upstream);
    expect(first.replayed).toBe(false);
    expect(recorder.recordedCount).toBe(1);
    expect(recorder.exchanges).toHaveLength(1);

    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const again = await player.handle(req(messages("hi")), never);
    expect(again.replayed).toBe(true);
    expect(again.status).toBe(first.status);
    expect(again.headers["content-type"]).toEqual(first.headers["content-type"]);
    expect(JSON.parse(text(again))).toEqual(JSON.parse(text(first)));
    expect(player.recordedCount).toBe(0);
    expect(() => player.assertConsumed()).not.toThrow();
  });

  it("stores the exchange in the fixture shape, with only content-type kept", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(
      req({ ...messages("hi"), user: "u1", stream_options: { include_usage: true } }),
      provider().upstream,
    );
    const [exchange] = recorder.exchanges;
    expect(exchange).toEqual({
      key: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      method: "POST",
      host: "api.openai.com",
      path: "/v1/chat/completions",
      request: { body: messages("hi") },
      response: { status: 200, headers: { "content-type": "application/json" }, body: { n: 1 } },
    });
  });

  it("replays identical requests in recorded order", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    const live = provider();
    for (let i = 0; i < 3; i++) await recorder.handle(req(messages("same")), live.upstream);
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const ns = [];
    for (let i = 0; i < 3; i++) ns.push(JSON.parse(text(await player.handle(req(messages("same")), never))).n);
    expect(ns).toEqual([1, 2, 3]);
  });

  it("explains a miss with a diff against the closest recording", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    const live = provider();
    await recorder.handle(
      req({ model: "gpt-x", messages: [{ role: "user", content: "totally different" }], tools: [] }),
      live.upstream,
    );
    await recorder.handle(
      req({ model: "gpt-x", messages: [{ role: "user", content: "Refund order 42" }] }),
      live.upstream,
    );
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });

    const error = await player
      .handle(req({ model: "gpt-x", messages: [{ role: "user", content: "Refund order 43" }], temperature: 0 }), never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReplayMissError);
    const miss = error as ReplayMissError;
    expect(miss.code).toBe("evals.recording_miss");
    expect(miss.diff).toEqual([
      'messages[0].content: "Refund order 42" -> "Refund order 43"',
      "temperature: (missing) -> 0",
    ]);
    expect(miss.message).toBe(
      [
        "No recorded model response for POST api.openai.com/v1/chat/completions (replay mode).",
        "Closest recording differs in 2 places (recorded -> live):",
        '  messages[0].content: "Refund order 42" -> "Refund order 43"',
        "  temperature: (missing) -> 0",
        'Re-record with mode "record" or "auto" if this change is intentional.',
      ].join("\n"),
    );
    expect(player.misses).toEqual([
      { key: miss.key, method: "POST", host: "api.openai.com", path: "/v1/chat/completions", message: miss.message },
    ]);
  });

  it("caps the diff at five lines and counts the rest", async () => {
    const recorded = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 };
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req(recorded), provider().upstream);
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const error = (await player.handle(req({}), never).catch((e: unknown) => e)) as ReplayMissError;
    expect(error.diff).toHaveLength(5);
    expect(error.message).toContain("  ... and 2 more");
  });

  it("says when identical calls outnumber the recording", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req(messages("once")), provider().upstream);
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    await player.handle(req(messages("once")), never);
    await expect(player.handle(req(messages("once")), never)).rejects.toThrow(
      "all 1 recorded response was already used",
    );
  });

  it("says when nothing was recorded for the endpoint", async () => {
    const empty = new ReplaySession({ mode: "replay", exchanges: [] });
    await expect(empty.handle(req({}), never)).rejects.toThrow("The fixture has no recorded exchanges.");
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req({}, new URL("https://api.openai.com/v1/embeddings")), provider().upstream);
    const other = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    await expect(other.handle(req({}), never)).rejects.toThrow(
      "Nothing was recorded for this endpoint (1 recorded exchange",
    );
  });

  it("auto replays hits and records only misses", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req(messages("known")), provider().upstream);

    const live = provider();
    const auto = new ReplaySession({ mode: "auto", exchanges: recorder.exchanges });
    await auto.handle(req(messages("known")), live.upstream);
    await auto.handle(req(messages("new")), live.upstream);
    expect(live.calls).toHaveLength(1);
    expect(auto.recordedCount).toBe(1);
    expect(auto.exchanges.map((e) => e.request.body)).toEqual([messages("known"), messages("new")]);
  });

  it("record ignores existing exchanges; passthrough records nothing", async () => {
    const seed = new ReplaySession({ mode: "record" });
    await seed.handle(req(messages("x")), provider().upstream);

    const live = provider();
    const rerecord = new ReplaySession({ mode: "record", exchanges: seed.exchanges });
    await rerecord.handle(req(messages("x")), live.upstream);
    expect(live.calls).toHaveLength(1);

    const pass = new ReplaySession({ mode: "passthrough", exchanges: seed.exchanges });
    expect(pass.matches(CHAT)).toBe(false);
    await pass.handle(req(messages("x")), live.upstream);
    expect(pass.exchanges).toEqual([]);
    expect(pass.recordedCount).toBe(1);
  });

  it("serves transient failures but does not store them", async () => {
    const live = provider((_r, n) => ({
      status: n === 1 ? 429 : 200,
      headers: { "content-type": "application/json" },
      body: enc.encode(JSON.stringify({ n })),
    }));
    const recorder = new ReplaySession({ mode: "record" });
    expect((await recorder.handle(req(messages("x")), live.upstream)).status).toBe(429);
    expect((await recorder.handle(req(messages("x")), live.upstream)).status).toBe(200);
    expect(recorder.recordedCount).toBe(2);
    expect(recorder.exchanges.map((e) => e.response.status)).toEqual([200]);
  });

  it("records SSE as events and replays one chunk per event", async () => {
    const wire = 'event: a\ndata: {"x":1}\n\n: comment\nid: 7\nevent: b\ndata: line1\ndata: line2\n\ndata: [DONE]\n\n';
    const live = provider(() => ({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: enc.encode(wire),
    }));
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req({ stream: true }), live.upstream);
    expect(recorder.exchanges[0]?.response.events).toEqual([
      { event: "a", data: '{"x":1}' },
      { event: "b", data: "line1\nline2" },
      { data: "[DONE]" },
    ]);
    const served = await new ReplaySession({ mode: "replay", exchanges: recorder.exchanges }).handle(
      req({ stream: true }),
      never,
    );
    expect(served.chunks.map((c) => dec.decode(c))).toEqual([
      'event: a\ndata: {"x":1}\n\n',
      "event: b\ndata: line1\ndata: line2\n\n",
      "data: [DONE]\n\n",
    ]);
  });

  it("stores non-JSON bodies as text and JSON string literals verbatim", async () => {
    const bodies = ["plain words", '"a json string"', ""];
    for (const body of bodies) {
      const live = provider(() => ({ status: 200, headers: { "content-type": "text/plain" }, body: enc.encode(body) }));
      const recorder = new ReplaySession({ mode: "record" });
      const served = await recorder.handle(req({ q: body }), live.upstream);
      expect(text(served)).toBe(body);
      const replayed = await new ReplaySession({ mode: "replay", exchanges: recorder.exchanges }).handle(
        req({ q: body }),
        never,
      );
      expect(text(replayed)).toBe(body);
    }
  });

  it("masks credentials in stored bodies and runs the redact hook last", async () => {
    const live = provider(() => ({
      status: 200,
      headers: { "content-type": "application/json", authorization: "Bearer sk-live-should-never-be-stored" },
      body: enc.encode(JSON.stringify({ echo: "sk-ant-" + "api03-ABCDEFGHIJKLMNOPQRSTUVWX", email: "a@b.c" })),
    }));
    const recorder = new ReplaySession({
      mode: "record",
      redact: (e) => ({
        ...e,
        response: { ...e.response, body: { ...(e.response.body as object), email: "[EMAIL]" } },
      }),
    });
    await recorder.handle(req({ prompt: "token Bearer abcdefghijkl here" }), live.upstream);
    const stored = JSON.stringify(recorder.exchanges);
    expect(stored).not.toContain("sk-ant");
    expect(stored).not.toContain("sk-live");
    expect(stored).not.toContain("abcdefghijkl");
    expect(stored).not.toContain("a@b.c");
    expect(recorder.exchanges[0]?.response.body).toEqual({ echo: "[REDACTED]", email: "[EMAIL]" });
    expect(recorder.exchanges[0]?.request.body).toEqual({ prompt: "token Bearer [REDACTED] here" });
  });

  it("matches recordings made before an ignore path was added", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req({ q: 1, trace_id: "t-1" }), provider().upstream);
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges, ignore: ["trace_id"] });
    const served = await player.handle(req({ q: 1, trace_id: "t-2" }), never);
    expect(served.replayed).toBe(true);
  });

  it("assertConsumed reports recordings the run never used", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    await recorder.handle(req(messages("a")), provider().upstream);
    await recorder.handle(req(messages("b")), provider().upstream);
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    await player.handle(req(messages("a")), never);
    expect(player.unused).toHaveLength(1);
    expect(() => player.assertConsumed()).toThrow(ReplayUnusedError);
    expect(() => player.assertConsumed()).toThrow(
      "1 recorded model call was never requested: POST api.openai.com/v1/chat/completions",
    );
  });

  it("serves fixtures written by hand with defaults for missing headers", async () => {
    const exchanges: Exchange[] = [
      {
        key: "sha256:hand",
        method: "GET",
        host: "api.openai.com",
        path: "/v1/models",
        request: {},
        response: { status: 204 },
      },
    ];
    const player = new ReplaySession({ mode: "replay", exchanges });
    const served = await player.handle(
      { method: "GET", url: new URL("https://api.openai.com/v1/models"), body: null },
      never,
    );
    expect(served).toEqual({ status: 204, headers: {}, chunks: [], replayed: true });
  });

  it("rejects an unknown mode", () => {
    expect(() => new ReplaySession({ mode: "live" as never })).toThrow("mode must be one of");
  });
});

describe("diffJson", () => {
  it("walks objects and arrays and formats awkward keys", () => {
    const d = diffJson({ a: [1, 2], "b.c": { x: true } }, { a: [1, 3, 4], "b.c": {} });
    expect(d.lines).toEqual(["a[1]: 2 -> 3", "a[2]: (missing) -> 4", '["b.c"].x: true -> (missing)']);
    expect(d.count).toBe(3);
  });

  it("treats 1 and 1.0 as equal and truncates long values", () => {
    expect(diffJson({ n: 1 }, { n: 1.0 }).count).toBe(0);
    const [line] = diffJson("x".repeat(100), "y").lines;
    expect(line).toBe(`body: "${"x".repeat(56)}... -> "y"`);
  });

  it("formats paths", () => {
    expect(formatPath([])).toBe("body");
    expect(formatPath(["messages", 3, "content"])).toBe("messages[3].content");
    expect(formatPath([0, "a b"])).toBe('[0]["a b"]');
  });
});

describe("sse", () => {
  it("round-trips events and handles CRLF and bare fields", () => {
    expect(parseSse("event: x\r\ndata\r\n\r\ndata:no-space\n\n")).toEqual([
      { event: "x", data: "" },
      { data: "no-space" },
    ]);
    expect(formatSseEvent({ event: "only" })).toBe("event: only\n\n");
  });
});
