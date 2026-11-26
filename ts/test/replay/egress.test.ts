/**
 * Adversarial-review findings, reproduced first and pinned here:
 * 1. Strict replay failed open: hosts outside the default list and non-fetch transports went live in CI.
 * 2. Record mode changed what the caller saw: binary bodies corrupted, JSON rewritten, secrets masked live.
 * 8. Redaction was narrow and never reached fixture trajectories.
 */

/**
 * Adversarial-review findings, reproduced first and pinned here:
 * 1. Strict replay failed open: hosts outside the default list and non-fetch transports went live in CI.
 * 2. Record mode changed what the caller saw: binary bodies corrupted, JSON rewritten, secrets masked live.
 * 8. Redaction was narrow and never reached fixture trajectories.
 */
import http, { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import tls from "node:tls";
import { emit } from "@viewportai/core";
import OpenAI from "openai";
import { request as undiciRequest } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { caseHash, memoryFixtureStore } from "../../src/fixture.js";
import { wrap } from "../../src/openai/index.js";
import {
  DEFAULT_HOSTS,
  type Exchange,
  maskSecrets,
  maskTrajectory,
  ReplayBlockedError,
  ReplaySession,
  uninstallReplay,
  withReplay,
} from "../../src/replay/index.js";
import { hostMatcher } from "../../src/replay/normalize.js";
import { runCase, runCases } from "../../src/run/runner.js";

/** Bytes that are not UTF-8: decoding them as text would turn them into U+FFFD. */
const AUDIO = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x0f, 0xf0, 0x00, 0xc3, 0x28, 0x80, 0xfe, 0x00, 0x01]);
/** JSON a parse-and-print round trip would change: a big integer, `1.0`, and a bearer token. */
const LOSSY = '{"id": 12345678901234567890, "temperature": 1.0, "auth": "Bearer abcdefgh12345678"}';

let port = 0;
let hits = 0;
let server: ReturnType<typeof createServer>;
beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    hits++;
    req.resume();
    req.on("end", () => {
      if (req.url === "/audio") {
        res.writeHead(200, { "content-type": "audio/mpeg", "x-request-id": "req_audio" });
        res.end(AUDIO);
      } else if (req.url === "/lossy") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(LOSSY);
      } else if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('event: a\ndata: {"x":1.0}\n\nevent: b\ndata: sk-proj-' + "ABCDEFGHIJKLMNOPQRSTUVWX\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            created: 1,
            model: "m",
            choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  uninstallReplay();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

/** `127.0.0.1` plays the provider; `localhost` (same server) plays a host nobody listed. */
const strict = (exchanges: readonly Exchange[] = [], allowHosts: string[] = []): ReplaySession =>
  new ReplaySession({ mode: "replay", exchanges, hosts: ["127.0.0.1"], allowHosts });

const errorOf = (start: (onError: (e: Error) => void) => void): Promise<Error> =>
  new Promise((resolve) => start(resolve));

describe("finding 1: strict replay fails closed", () => {
  it("blocks fetch to a host outside the provider list and counts it", async () => {
    const s = strict();
    const before = hits;
    const err = await withReplay(s, () => fetch(`http://localhost:${port}/json`)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReplayBlockedError);
    expect((err as ReplayBlockedError).code).toBe("evals.replay_blocked");
    expect((err as Error).message).toContain(`localhost:${port} (fetch)`);
    expect((err as Error).message).toContain("replay.hosts");
    expect(hits).toBe(before);
    expect(s.blocked).toEqual([expect.objectContaining({ host: "localhost", port, transport: "fetch" })]);
  });

  it("blocks undici.request", async () => {
    const s = strict();
    const before = hits;
    await expect(withReplay(s, () => undiciRequest(`http://localhost:${port}/json`))).rejects.toBeInstanceOf(
      ReplayBlockedError,
    );
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => b.transport)).toEqual(["undici"]);
  });

  it("blocks node:http, the transport @aws-sdk uses", async () => {
    const s = strict();
    const before = hits;
    const err = await withReplay(s, () =>
      errorOf((done) => http.get(`http://localhost:${port}/json`).on("error", done)),
    );
    expect(err).toBeInstanceOf(ReplayBlockedError);
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => b.transport)).toEqual(["node:http"]);
  });

  it("blocks a raw TCP socket and a TLS socket", async () => {
    const s = strict();
    const before = hits;
    const tcp = await withReplay(s, () =>
      errorOf((done) => net.connect({ host: "localhost", port }).on("error", done)),
    );
    const secure = await withReplay(s, () =>
      errorOf((done) => tls.connect({ host: "localhost", port, rejectUnauthorized: false }).on("error", done)),
    );
    expect(tcp).toBeInstanceOf(ReplayBlockedError);
    expect(secure).toBeInstanceOf(ReplayBlockedError);
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => b.transport)).toEqual(["net", "tls"]);
  });

  it("blocks loopback too, unless allowHosts lists it", async () => {
    const blocked = strict();
    await expect(withReplay(blocked, () => fetch(`http://localhost:${port}/json`))).rejects.toThrow(ReplayBlockedError);
    const allowed = strict([], ["localhost"]);
    const res = await withReplay(allowed, async () => {
      const viaFetch = await (await fetch(`http://localhost:${port}/json`)).json();
      const viaHttp = await new Promise<number>((resolve, reject) =>
        http.get(`http://localhost:${port}/json`, (r) => resolve(r.statusCode ?? 0)).on("error", reject),
      );
      return { viaFetch, viaHttp };
    });
    expect(res.viaHttp).toBe(200);
    expect(res.viaFetch).toMatchObject({ id: "chatcmpl-1" });
    expect(allowed.blocked).toEqual([]);
  });

  it("does not block outside strict replay", async () => {
    for (const mode of ["record", "auto", "passthrough"] as const) {
      const s = new ReplaySession({ mode, hosts: ["127.0.0.1"] });
      const code = await withReplay(
        s,
        () =>
          new Promise<number>((resolve, reject) =>
            http.get(`http://localhost:${port}/json`, (r) => resolve(r.statusCode ?? 0)).on("error", reject),
          ),
      );
      expect(code).toBe(200);
      expect(s.blocked).toEqual([]);
    }
  });

  it("records and replays node:http provider calls through the session proxy", async () => {
    const call = (): Promise<{ status: number; body: Buffer }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, path: "/audio", method: "POST", headers: { "content-type": "application/json" } },
          (res) => {
            const parts: Buffer[] = [];
            res.on("data", (c: Buffer) => parts.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts) }));
          },
        );
        req.on("error", reject);
        req.end('{"text":"hello"}');
      });
    const recorder = new ReplaySession({ mode: "record", hosts: ["127.0.0.1"] });
    const live = await withReplay(recorder, call);
    expect(live.body.equals(AUDIO)).toBe(true);
    expect(recorder.exchanges).toHaveLength(1);
    expect(recorder.exchanges[0]?.host).toBe("127.0.0.1");

    const before = hits;
    const player = strict(recorder.exchanges);
    const replayed = await withReplay(player, call);
    expect(hits).toBe(before);
    expect(replayed.status).toBe(200);
    expect(replayed.body.equals(AUDIO)).toBe(true);
    expect(player.blocked).toEqual([]);
  });

  it("a wrapped client registers its baseURL host, so a gateway records and replays", async () => {
    const make = () => wrap(new OpenAI({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test", maxRetries: 0 }));
    const ask = (client: OpenAI) =>
      client.chat.completions.create({ model: "m", messages: [{ role: "user", content: "hi" }] });
    // No `hosts` entry: only the wrapper tells the session about 127.0.0.1.
    const recorder = new ReplaySession({ mode: "record" });
    await withReplay(recorder, () => ask(make()));
    expect(recorder.exchanges.map((e) => e.host)).toEqual(["127.0.0.1"]);

    const before = hits;
    const player = new ReplaySession({ mode: "replay", exchanges: recorder.exchanges });
    const answer = await withReplay(player, () => ask(make()));
    expect(answer.choices[0]?.message.content).toBe("hi");
    expect(hits).toBe(before);
  });

  it("covers the hosted providers by default", () => {
    const match = hostMatcher(DEFAULT_HOSTS);
    for (const url of [
      "https://openrouter.ai/api/v1/chat/completions",
      "https://api.portkey.ai/v1/chat/completions",
      "https://api.groq.com/openai/v1/chat/completions",
      "https://api.mistral.ai/v1/chat/completions",
      "https://api.together.xyz/v1/chat/completions",
      "https://api.fireworks.ai/inference/v1/chat/completions",
      "https://api.deepseek.com/chat/completions",
      "https://api.x.ai/v1/chat/completions",
      "https://api.cerebras.ai/v1/chat/completions",
      "https://my-res.openai.azure.com/openai/deployments/d/chat/completions",
      "https://my-res.services.ai.azure.com/models/chat/completions",
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse",
      "https://us-central1-aiplatform.googleapis.com/v1/projects/p",
      "https://aiplatform.googleapis.com/v1/projects/p",
    ]) {
      expect(match(new URL(url)), url).toBe(true);
    }
    expect(match(new URL("https://example.com/v1"))).toBe(false);
  });

  it("errors the case even when the agent swallows the blocked call", async () => {
    const c = { id: "swallow", input: "x", expect: { output: "ok" } };
    const path = "/virtual/evals/__fixtures__/swallow.fixture.json";
    const store = memoryFixtureStore({
      [path]: {
        id: "swallow",
        case_hash: caseHash(c),
        runs: [{ exchanges: [], trajectory: { events: [{ type: "model_call", model: "m" }], output: "ok" } }],
      },
    });
    const config = resolveConfig({
      agent: async () => {
        emit({ type: "model_call", model: "m" });
        try {
          await fetch(`http://localhost:${port}/json`);
        } catch {
          // an agent that hides network errors must not hide a live call
        }
        return "ok";
      },
    });
    const lc = { case: c, file: "/virtual/evals/swallow.yaml", index: 0 };
    const v = await runCase(lc, { mode: "replay", config, store, ci: true });
    expect(v.status).toBe("error");
    expect(v.error?.code).toBe("evals.replay_blocked");
    expect(v.error?.message).toBe(
      `replay blocked localhost:${port} (fetch); replay only serves recorded responses. Add a model provider's host to replay.hosts and re-record, or add your own service to replay.allow_hosts (or fake it)`,
    );
    expect(v.blocked).toBe(1);
    const report = await runCases([lc], { mode: "replay", config, store, ci: true });
    expect(report.blocked).toBe(1);
    expect(report.ok).toBe(false);
  });

  it("allow_hosts on the case lets its own service through", async () => {
    const c = { id: "svc", input: "x", replay: { allow_hosts: ["localhost"] }, expect: { output: "ok" } };
    const path = "/virtual/evals/__fixtures__/svc.fixture.json";
    const store = memoryFixtureStore({
      [path]: {
        id: "svc",
        case_hash: caseHash(c),
        runs: [{ exchanges: [], trajectory: { events: [{ type: "model_call", model: "m" }], output: "ok" } }],
      },
    });
    const config = resolveConfig({
      agent: async () => {
        emit({ type: "model_call", model: "m" });
        await (await fetch(`http://localhost:${port}/json`)).json();
        return "ok";
      },
    });
    const v = await runCase({ case: c, file: "/virtual/evals/svc.yaml", index: 0 }, { mode: "replay", config, store });
    expect(v.status).toBe("pass");
    expect(v.blocked).toBeUndefined();
  });
});

describe("finding 2: recording never changes what the caller receives", () => {
  const recordAndReplay = async (path: string) => {
    const recorder = new ReplaySession({ mode: "record", hosts: ["127.0.0.1"] });
    const live = await withReplay(recorder, async () => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "{}" });
      return {
        type: res.headers.get("content-type"),
        id: res.headers.get("x-request-id"),
        bytes: new Uint8Array(await res.arrayBuffer()),
      };
    });
    const player = strict(recorder.exchanges);
    const replayed = await withReplay(player, async () => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "{}" });
      return { type: res.headers.get("content-type"), bytes: new Uint8Array(await res.arrayBuffer()) };
    });
    return { live, replayed, exchange: recorder.exchanges[0] as Exchange };
  };

  it("passes binary bodies through byte for byte, stores them as base64 and replays them exactly", async () => {
    const { live, replayed, exchange } = await recordAndReplay("/audio");
    expect(Buffer.from(live.bytes).equals(AUDIO)).toBe(true);
    expect(live.id).toBe("req_audio");
    expect(exchange.response).toEqual({
      status: 200,
      headers: { "content-type": "audio/mpeg" },
      body: AUDIO.toString("base64"),
      encoding: "base64",
    });
    expect(replayed.type).toBe("audio/mpeg");
    expect(Buffer.from(replayed.bytes).equals(AUDIO)).toBe(true);
  });

  it("serves the provider's JSON untouched live, masks only the stored copy, and replays the stored text", async () => {
    const { live, replayed, exchange } = await recordAndReplay("/lossy");
    expect(Buffer.from(live.bytes).toString("utf8")).toBe(LOSSY);
    // Numbers a round trip would change keep the body as raw text; the placeholder is masked in storage only.
    expect(exchange.response.body).toBe(LOSSY.replace("Bearer abcdefgh12345678", "Bearer [REDACTED]"));
    expect(Buffer.from(replayed.bytes).toString("utf8")).toBe(exchange.response.body);
  });

  it("streams the provider's SSE bytes untouched on the recording run", async () => {
    const { live, exchange } = await recordAndReplay("/stream");
    expect(Buffer.from(live.bytes).toString("utf8")).toBe(
      'event: a\ndata: {"x":1.0}\n\nevent: b\ndata: sk-proj-' + "ABCDEFGHIJKLMNOPQRSTUVWX\n\n",
    );
    expect(exchange.response.events).toEqual([
      { event: "a", data: '{"x":1.0}' },
      { event: "b", data: "[REDACTED]" },
    ]);
  });
});

describe("finding 8: redaction", () => {
  it("masks the common credential shapes", () => {
    const cases: Array<[string, string]> = [
      ["token ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789", "token [REDACTED]"],
      ["gho_" + "abcdefghijklmnopqrstuvwxyz0123456789AB", "[REDACTED]"],
      ["github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", "[REDACTED]"],
      ["sk_live_" + "51Habcdefghijklmnop", "[REDACTED]"],
      ["rk_live_" + "51Habcdefghijklmnop", "[REDACTED]"],
      ["whsec_" + "abcdefghijklmnopqrstuvwx", "[REDACTED]"],
      ["xoxb-" + "1234567890-abcdefghij", "[REDACTED]"],
      [
        "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        "[REDACTED]",
      ],
      ["postgres://admin:hunter22@db.internal:5432/app", "postgres://[REDACTED]@db.internal:5432/app"],
      ["sk-ant-" + "api03-abcdefghijklmnopqrstuv", "[REDACTED]"],
      ["sk-proj-" + "abcdefghijklmnopqrstuv", "[REDACTED]"],
    ];
    for (const [input, masked] of cases) expect(maskSecrets(input), input).toBe(masked);
    expect(maskSecrets("https://example.com/path and ghp_short")).toBe("https://example.com/path and ghp_short");
  });

  it("masks the trajectory written to a fixture, then runs redactTrajectory", async () => {
    const store = memoryFixtureStore();
    const c = { id: "secret", input: "x", expect: { output: { contains: "token" } } };
    const v = await runCase(
      { case: c, file: "/virtual/evals/secret.yaml", index: 0 },
      {
        mode: "record",
        config: resolveConfig({
          agent: () => {
            emit({
              type: "tool_call",
              tool_name: "gh",
              args: { auth: "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789" },
            });
            emit({ type: "model_call", model: "m" });
            return "your token is xoxb-" + "1234567890-abcdefghij and internal-id-42";
          },
          replay: {
            redactTrajectory: (t) => ({ ...t, output: String(t.output).replace("internal-id-42", "[ID]") }),
          },
        }),
        store,
        ci: false,
      },
    );
    expect(v.status).toBe("pass");
    const stored = store.files.get("/virtual/evals/__fixtures__/secret.fixture.json")?.runs[0]?.trajectory;
    expect(stored?.output).toBe("your token is [REDACTED] and [ID]");
    expect(JSON.stringify(stored)).not.toContain("ghp_");
  });

  it("maskTrajectory does not mutate its input", () => {
    const t = { events: [], output: "sk-proj-" + "abcdefghijklmnopqrstuv" };
    expect(maskTrajectory(t).output).toBe("[REDACTED]");
    expect(t.output).toBe("sk-proj-" + "abcdefghijklmnopqrstuv");
  });
});

describe("finding 8: exporters send masked payloads", () => {
  it("masks secrets in every exporter request body", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { reporterFor } = await import("../../src/report/index.js");
    const spec = join(import.meta.dirname, "..", "..", "..", "spec", "exporters");
    const report = JSON.parse(readFileSync(join(spec, "report.json"), "utf8"));
    const secret = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789";
    report.verdicts[0].runs[0].trajectory.input = `use ${secret}`;
    report.verdicts[0].runs[0].trajectory.output = "db at postgres://admin:hunter22@db.internal/app";
    const env = JSON.parse(readFileSync(join(spec, "langfuse.golden.json"), "utf8")).env as Record<string, string>;
    for (const name of ["langfuse", "braintrust", "langsmith", "phoenix"]) {
      const bodies: string[] = [];
      const r = reporterFor(name, {
        out: { write: () => {} },
        env,
        runId: "run-1",
        now: () => 1767225600000,
        fetch: async (url: string, init: { body: string }) => {
          bodies.push(init.body);
          return new Response(JSON.stringify(new URL(url).pathname.includes("project") ? { id: "p" } : { id: "x" }));
        },
        sleep: async () => {},
      });
      await r.onRunEnd?.(report);
      expect(bodies.length, name).toBeGreaterThan(0);
      expect(bodies.join("\n"), name).not.toContain(secret);
      expect(bodies.join("\n"), name).not.toContain("hunter22");
    }
  });
});
