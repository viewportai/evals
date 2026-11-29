import { getGlobalDispatcher, fetch as undiciFetch, request as undiciRequest } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Exchange } from "../../src/replay/index.js";
import {
  currentSession,
  installReplay,
  ReplayMissError,
  ReplaySession,
  uninstallReplay,
  withReplay,
} from "../../src/replay/index.js";
import type { FakeUpstream } from "./fake-upstream.js";
import { SSE_EVENTS, startFakeUpstream } from "./fake-upstream.js";

// Captured before any install: calling it later exercises the undici dispatcher layer, like an SDK client that
// grabbed `fetch` when it was constructed.
const capturedFetch = globalThis.fetch;

let up: FakeUpstream;
beforeAll(async () => {
  up = await startFakeUpstream();
});
afterAll(async () => {
  uninstallReplay();
  await up.close();
});

/** Treat the fake upstream's host as a provider. */
const session = (mode: ReplaySession["mode"], exchanges: readonly Exchange[] = []): ReplaySession =>
  new ReplaySession({ mode, exchanges, hosts: ["127.0.0.1"] });

const post = (path: string, body: unknown): Promise<Response> =>
  fetch(`${up.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sk-test-abcdefghijklmnopqrstuvwxyz" },
    body: JSON.stringify(body),
  });

async function recordChat(body: unknown): Promise<readonly Exchange[]> {
  const recorder = session("record");
  await withReplay(recorder, async () => (await post("/v1/chat", body)).json());
  return recorder.exchanges;
}

describe("withReplay over globalThis.fetch", () => {
  it("records then replays an identical response with no upstream traffic", async () => {
    const recorder = session("record");
    const recorded = await withReplay(recorder, async () => (await post("/v1/chat", { q: "hi" })).json());
    expect(recorder.recordedCount).toBe(1);

    const hits = up.seen.length;
    const player = session("replay", recorder.exchanges);
    const replayed = await withReplay(player, async () => {
      const res = await post("/v1/chat", { q: "hi" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.url).toBe(`${up.url}/v1/chat`);
      return res.json();
    });
    expect(replayed).toEqual(recorded);
    expect(up.seen.length).toBe(hits);
  });

  it("never stores request headers", async () => {
    const exchanges = await recordChat({ q: "headers" });
    expect(JSON.stringify(exchanges)).not.toContain("sk-test");
    expect(up.seen.at(-1)?.headers.authorization).toBe("Bearer sk-test-abcdefghijklmnopqrstuvwxyz");
  });

  it("accepts Request objects, URL objects, and string, byte and stream bodies", async () => {
    const exchanges = await recordChat({ q: "shapes" });
    const player = session("replay", [...exchanges, ...exchanges, ...exchanges, ...exchanges]);
    const json = JSON.stringify({ q: "shapes" });
    const results = await withReplay(player, async () => {
      const url = new URL(`${up.url}/v1/chat`);
      const asRequest = await fetch(new Request(url, { method: "POST", body: json }));
      const asBytes = await fetch(url, { method: "POST", body: new TextEncoder().encode(json) });
      const asStream = await fetch(url.href, {
        method: "POST",
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(json.slice(0, 5)));
            c.enqueue(new TextEncoder().encode(json.slice(5)));
            c.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
      const asString = await fetch(url.href, { method: "POST", body: json });
      return Promise.all([asRequest, asBytes, asStream, asString].map((r) => r.json()));
    });
    expect(results.map((r) => (r as { echo: unknown }).echo)).toEqual(Array(4).fill({ q: "shapes" }));
    expect(player.misses).toEqual([]);
  });

  it("throws ReplayMissError with a diff on a miss", async () => {
    const exchanges = await recordChat({ messages: [{ role: "user", content: "x" }] });
    const player = session("replay", exchanges);
    const error = await withReplay(player, () =>
      post("/v1/chat", { messages: [{ role: "user", content: "y" }] }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReplayMissError);
    expect((error as ReplayMissError).message).toContain('messages[0].content: "x" -> "y"');
  });

  it("auto records only misses", async () => {
    const exchanges = await recordChat({ q: "known" });
    const auto = session("auto", exchanges);
    const before = up.seen.length;
    await withReplay(auto, async () => {
      await (await post("/v1/chat", { q: "known" })).json();
      await (await post("/v1/chat", { q: "unknown" })).json();
    });
    expect(up.seen.length - before).toBe(1);
    expect(auto.recordedCount).toBe(1);
    expect(auto.exchanges).toHaveLength(2);
  });

  it("replays SSE chunk by chunk", async () => {
    const recorder = session("record");
    await withReplay(recorder, async () => (await post("/v1/stream", { stream: true })).text());
    expect(recorder.exchanges[0]?.response.events).toEqual(SSE_EVENTS);

    const player = session("replay", recorder.exchanges);
    const chunks = await withReplay(player, async () => {
      const res = await post("/v1/stream", { stream: true });
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const out: string[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(new TextDecoder().decode(value));
      }
      return out;
    });
    expect(chunks).toEqual(SSE_EVENTS.map((e) => `event: ${e.event}\ndata: ${e.data}\n\n`));
  });

  it("lets non-provider hosts through outside strict replay", async () => {
    for (const mode of ["record", "auto", "passthrough"] as const) {
      const s = new ReplaySession({ mode, exchanges: [] });
      const before = up.seen.length;
      const body = await withReplay(s, async () => (await fetch(`${up.url}/v1/text`)).text());
      expect(body).toBe("just text");
      expect(up.seen.length).toBe(before + 1);
      expect(s.exchanges).toEqual([]);
      expect(s.blocked).toEqual([]);
    }
  });

  it("lets a host in allowHosts through strict replay", async () => {
    const player = new ReplaySession({ mode: "replay", exchanges: [], allowHosts: ["localhost"] });
    const before = up.seen.length;
    const body = await withReplay(player, async () => (await fetch(`${up.url}/v1/text`)).text());
    expect(body).toBe("just text");
    expect(up.seen.length).toBe(before + 1);
    expect(player.blocked).toEqual([]);
  });

  it("isolates concurrent scopes", async () => {
    const a = await recordChat({ q: "a" });
    const b = await recordChat({ q: "b" });
    const sa = session("replay", a);
    const sb = session("replay", b);
    const run = (s: ReplaySession, q: string) =>
      withReplay(s, async () => {
        await new Promise((r) => setTimeout(r, Math.random() * 10));
        expect(currentSession()).toBe(s);
        return (await (await post("/v1/chat", { q })).json()) as { echo: unknown };
      });
    const [ra, rb] = await Promise.all([run(sa, "a"), run(sb, "b")]);
    expect(ra.echo).toEqual({ q: "a" });
    expect(rb.echo).toEqual({ q: "b" });
    expect(currentSession()).toBeUndefined();
    // Each session only knows its own recording.
    await expect(withReplay(sa, () => post("/v1/chat", { q: "b" }))).rejects.toBeInstanceOf(ReplayMissError);
  });

  it("does not intercept outside a scope", async () => {
    const before = up.seen.length;
    await (await post("/v1/chat", { q: "outside" })).json();
    expect(up.seen.length).toBe(before + 1);
  });
});

describe("undici dispatcher layer", () => {
  it("intercepts a fetch captured before install", async () => {
    const exchanges = await recordChat({ q: "captured" });
    const player = session("replay", exchanges);
    const before = up.seen.length;
    const body = await withReplay(player, async () => {
      const res = await capturedFetch(`${up.url}/v1/chat`, { method: "POST", body: JSON.stringify({ q: "captured" }) });
      return (await res.json()) as { echo: unknown };
    });
    expect(body.echo).toEqual({ q: "captured" });
    expect(up.seen.length).toBe(before);
  });

  it("serves response headers to a captured fetch, in record and replay", async () => {
    const recorder = session("record");
    const recorded = await withReplay(recorder, async () => {
      const res = await capturedFetch(`${up.url}/v1/chat`, { method: "POST", body: JSON.stringify({ q: "h" }) });
      return { type: res.headers.get("content-type"), body: (await res.json()) as { echo: unknown } };
    });
    expect(recorded.type).toBe("application/json");
    expect(recorded.body.echo).toEqual({ q: "h" });
    const replayed = await withReplay(session("replay", recorder.exchanges), async () => {
      const res = await capturedFetch(`${up.url}/v1/chat`, { method: "POST", body: JSON.stringify({ q: "h" }) });
      return res.headers.get("content-type");
    });
    expect(replayed).toBe("application/json");
  });

  it("hands a modern handler raw headers on the controller, as undici 8 (Node 26) fetch reads them", async () => {
    const exchanges = await recordChat({ q: "raw" });
    const seen = await withReplay(session("replay", exchanges), () => {
      const url = new URL(`${up.url}/v1/chat`);
      return new Promise<{ raw: string[]; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
        const parts: Buffer[] = [];
        let raw: string[] = [];
        let headers: Record<string, unknown> = {};
        getGlobalDispatcher().dispatch(
          { origin: url.origin, path: url.pathname, method: "POST", body: JSON.stringify({ q: "raw" }), headers: {} },
          {
            onRequestStart() {},
            onResponseStart(controller, _status, h) {
              // undici 8's fetch: `controller?.rawHeaders ?? []`, and an array wins over the headers object.
              const r = (controller as unknown as { rawHeaders?: Buffer[] }).rawHeaders ?? [];
              raw = r.map((b) => b.toString("latin1"));
              headers = h;
            },
            onResponseData(_controller, chunk) {
              parts.push(chunk);
            },
            onResponseEnd() {
              resolve({ raw, headers, body: Buffer.concat(parts).toString("utf8") });
            },
            onResponseError(_controller, error) {
              reject(error);
            },
          },
        );
      });
    });
    expect(seen.raw).toContain("content-type");
    expect(seen.raw[seen.raw.indexOf("content-type") + 1]).toBe("application/json");
    expect(seen.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(seen.body).echo).toEqual({ q: "raw" });
  });

  it("records and replays undici.request", async () => {
    const recorder = session("record");
    const recorded = await withReplay(recorder, async () => {
      const res = await undiciRequest(`${up.url}/v1/chat`, { method: "POST", body: JSON.stringify({ q: "undici" }) });
      return res.body.json();
    });
    expect(recorder.recordedCount).toBe(1);
    const before = up.seen.length;
    const player = session("replay", recorder.exchanges);
    const replayed = await withReplay(player, async () => {
      const res = await undiciRequest(`${up.url}/v1/chat`, { method: "POST", body: JSON.stringify({ q: "undici" }) });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/json");
      return res.body.json();
    });
    expect(replayed).toEqual(recorded);
    expect(up.seen.length).toBe(before);
  });

  it("streams SSE through undici.fetch and surfaces misses as the cause", async () => {
    const recorder = session("record");
    await withReplay(recorder, async () => (await post("/v1/stream", { stream: true })).text());
    const player = session("replay", recorder.exchanges);
    const text = await withReplay(player, async () => {
      const res = await undiciFetch(`${up.url}/v1/stream`, { method: "POST", body: JSON.stringify({ stream: true }) });
      return res.text();
    });
    expect(text).toBe(SSE_EVENTS.map((e) => `event: ${e.event}\ndata: ${e.data}\n\n`).join(""));

    const error = await withReplay(player, () =>
      undiciFetch(`${up.url}/v1/stream`, { method: "POST", body: JSON.stringify({ stream: false }) }),
    ).catch((e: unknown) => e);
    expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(ReplayMissError);
  });

  it("installs idempotently and restores on uninstall", () => {
    installReplay();
    const patchedFetch = globalThis.fetch;
    const patchedDispatcher = getGlobalDispatcher();
    installReplay();
    expect(globalThis.fetch).toBe(patchedFetch);
    expect(getGlobalDispatcher()).toBe(patchedDispatcher);
    uninstallReplay();
    expect(globalThis.fetch).toBe(capturedFetch);
    expect(getGlobalDispatcher()).not.toBe(patchedDispatcher);
    installReplay();
  });
});
