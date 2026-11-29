import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReplaySession, startReplayProxy, UPSTREAM_HEADER } from "../../src/replay/index.js";
import { authorize, resolveUpstream } from "../../src/replay/proxy.js";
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
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges, hosts: ["127.0.0.1"] });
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
    const port = new URL(up.url).port;
    const recorder = new ReplaySession({ mode: "record", hosts: [`127.0.0.1:${port}`] });
    const rec = await startReplayProxy(recorder, { upstreamScheme: "http" });
    try {
      const text = await (
        await fetch(`${rec.url}/__upstream/127.0.0.1:${port}/v1/stream`, { method: "POST", body: "{}" })
      ).text();
      expect(text).toBe(SSE_EVENTS.map((e) => `event: ${e.event}\ndata: ${e.data}\n\n`).join(""));
    } finally {
      await rec.close();
    }

    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges, hosts: [`127.0.0.1:${port}`] });
    const proxy = await startReplayProxy(player, { upstreamScheme: "http" });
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
      expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/);
      expect(proxy.env).toEqual({
        ANTHROPIC_BASE_URL: `${proxy.url}/__upstream/api.anthropic.com`,
        OPENAI_BASE_URL: `${proxy.url}/__upstream/api.openai.com/v1`,
      });
    } finally {
      await proxy.close();
    }
  });
});

/** A raw request with an explicit Host header (fetch does not let a caller set one). */
function raw(
  url: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; error: string | undefined }> {
  const { port } = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, error: res.headers["x-viewport-error"] as string }));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

describe("replay proxy is not an open relay", () => {
  it("refuses a non-loopback Host, a missing or wrong token, and hosts that are neither provider nor allowed", async () => {
    const port = new URL(up.url).port;
    const session = new ReplaySession({ mode: "record" });
    const proxy = await startReplayProxy(session, { upstreamScheme: "http" });
    const { pathname } = new URL(proxy.url);
    const before = up.seen.length;
    try {
      const route = `/__upstream/127.0.0.1:${port}/v1/chat`;
      // DNS rebinding: the right token, but the browser sends the attacker's host name.
      expect(await raw(proxy.url, `${pathname}${route}`, { host: "evil.example:80" })).toEqual({
        status: 403,
        error: "evals.replay_proxy_forbidden",
      });
      // Another local process without the token.
      expect((await raw(proxy.url, route)).status).toBe(403);
      expect((await raw(proxy.url, `/${"0".repeat(64)}${route}`)).status).toBe(403);
      expect((await raw(proxy.url, route, { [UPSTREAM_HEADER]: up.url })).status).toBe(403);
      // The token, but an upstream that is no provider host (cloud metadata, here a local server).
      expect(await raw(proxy.url, `${pathname}${route}`)).toEqual({
        status: 403,
        error: "evals.replay_proxy_forbidden_upstream",
      });
      expect(
        (await raw(proxy.url, `${pathname}/v1/chat`, { [UPSTREAM_HEADER]: "http://169.254.169.254" })).status,
      ).toBe(403);
    } finally {
      await proxy.close();
    }
    expect(up.seen.length).toBe(before);
    expect(session.exchanges).toEqual([]);
  });

  it("relays an allow-listed host live and never records it", async () => {
    const port = new URL(up.url).port;
    const session = new ReplaySession({ mode: "record", allowHosts: [`127.0.0.1:${port}`] });
    const proxy = await startReplayProxy(session, { upstreamScheme: "http" });
    try {
      const res = await fetch(`${proxy.url}/__upstream/127.0.0.1:${port}/v1/chat`, { method: "POST", body: "{}" });
      expect(res.status).toBe(200);
      await res.json();
    } finally {
      await proxy.close();
    }
    expect(session.exchanges).toEqual([]);
    expect(session.recordedCount).toBe(0);
  });
});

describe("authorize", () => {
  const token = "a".repeat(64);
  it.each([
    [`/${token}/v1/messages`, "127.0.0.1:5", "/v1/messages"],
    [`/${token}`, "localhost:5", "/"],
    [`/${token}?x=1`, "LOCALHOST:5", "/?x=1"],
    [`/${token}x/v1`, "127.0.0.1:5", undefined],
    [`/v1/${token}`, "127.0.0.1:5", undefined],
    [`/${token}/v1`, "127.0.0.1:6", undefined],
    [`/${token}/v1`, "127.0.0.2:5", undefined],
    [`/${token}/v1`, undefined, undefined],
  ])("%s (Host %s) -> %s", (path, host, expected) => {
    expect(authorize(path, { host }, 5, token)).toBe(expected);
  });
  it("lets the in-process layer vouch with the token header, and only with the right one", () => {
    expect(authorize("/v1/chat", { host: "api.openai.com", token }, 5, token)).toBe("/v1/chat");
    expect(authorize("/v1/chat", { host: "api.openai.com", token: "b".repeat(64) }, 5, token)).toBeUndefined();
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
