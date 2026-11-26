import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReplaySession, startReplayProxy, UPSTREAM_HEADER } from "../../src/replay/index.js";
import { resolveUpstream } from "../../src/replay/proxy.js";
import type { FakeUpstream } from "./fake-upstream.js";
import { SSE_EVENTS, startFakeUpstream } from "./fake-upstream.js";

let up: FakeUpstream;
beforeAll(async () => {
  up = await startFakeUpstream();
});
afterAll(async () => {
  await up.close();
});

describe("startReplayProxy", () => {
  it("records through the real upstream, then replays offline", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    const proxy = await startReplayProxy(recorder, { upstream: up.url });
    try {
      const res = await fetch(`${proxy.url}/v1/chat`, {
        method: "POST",
        headers: { "x-api-key": "sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz" },
        body: JSON.stringify({ q: "proxy" }),
      });
      expect(await res.json()).toEqual({ n: expect.any(Number), echo: { q: "proxy" } });
      expect(up.seen.at(-1)?.headers["x-api-key"]).toBe("sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz");
    } finally {
      await proxy.close();
    }
    expect(recorder.recordedCount).toBe(1);
    expect(recorder.exchanges[0]?.host).toBe("127.0.0.1");
    expect(JSON.stringify(recorder.exchanges)).not.toContain("sk-ant");

    const before = up.seen.length;
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const replay = await startReplayProxy(player, { upstream: "http://127.0.0.1:1" });
    try {
      // Same request routed by header instead of the default base: same host and path, same key.
      const res = await fetch(`${replay.url}/v1/chat`, {
        method: "POST",
        headers: { [UPSTREAM_HEADER]: up.url },
        body: JSON.stringify({ q: "proxy" }),
      });
      expect(((await res.json()) as { echo: unknown }).echo).toEqual({ q: "proxy" });
    } finally {
      await replay.close();
    }
    expect(up.seen.length).toBe(before);
  });

  it("streams SSE through the proxy and answers misses with a non-retryable 400", async () => {
    const recorder = new ReplaySession({ mode: "record" });
    const port = new URL(up.url).port;
    const rec = await startReplayProxy(recorder, { upstreamScheme: "http" });
    try {
      const text = await (
        await fetch(`${rec.url}/__upstream/127.0.0.1:${port}/v1/stream`, { method: "POST", body: "{}" })
      ).text();
      expect(text).toBe(SSE_EVENTS.map((e) => `event: ${e.event}\ndata: ${e.data}\n\n`).join(""));
    } finally {
      await rec.close();
    }

    const proxy = await startReplayProxy(new ReplaySession({ mode: "replay", exchanges: recorder.exchanges }), {
      upstreamScheme: "http",
    });
    try {
      const res = await fetch(`${proxy.url}/__upstream/127.0.0.1:${port}/v1/stream`, { method: "POST", body: "{}" });
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      let reads = 0;
      while (!(await reader.read()).done) reads++;
      expect(reads).toBeGreaterThanOrEqual(1);

      const miss = await fetch(`${proxy.url}/__upstream/127.0.0.1:${port}/v1/stream`, {
        method: "POST",
        body: '{"x":1}',
      });
      expect(miss.status).toBe(400);
      expect(miss.headers.get("x-should-retry")).toBe("false");
      expect(miss.headers.get("x-viewport-error")).toBe("evals.recording_miss");
      const body = (await miss.json()) as { error: { message: string } };
      expect(body.error.message).toContain("No recorded model response for POST 127.0.0.1/v1/stream");
    } finally {
      await proxy.close();
    }
  });

  it("exposes env vars for child processes", async () => {
    const proxy = await startReplayProxy(new ReplaySession({ mode: "replay" }));
    try {
      expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(proxy.env).toEqual({
        ANTHROPIC_BASE_URL: `${proxy.url}/__upstream/api.anthropic.com`,
        OPENAI_BASE_URL: `${proxy.url}/__upstream/api.openai.com/v1`,
      });
    } finally {
      await proxy.close();
    }
  });
});

describe("resolveUpstream", () => {
  const options = { upstream: "https://api.anthropic.com", upstreamScheme: "https" as const };
  it.each([
    ["/v1/messages", undefined, "https://api.anthropic.com/v1/messages"],
    ["/__upstream/api.openai.com/v1/chat/completions?x=1", undefined, "https://api.openai.com/v1/chat/completions?x=1"],
    ["/__upstream/api.openai.com", undefined, "https://api.openai.com/"],
    ["/v1/messages", "http://127.0.0.1:9/base/", "http://127.0.0.1:9/base/v1/messages"],
  ])("%s (header %s) -> %s", (path, header, expected) => {
    expect(resolveUpstream(path, header, options).href).toBe(expected);
  });
});
