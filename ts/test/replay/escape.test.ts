/**
 * Re-review findings, reproduced first: traffic that escaped strict replay because it ran with no session (a timer
 * armed before the scope, a worker thread, a child process), a node:http proxy that outlived its scope, and record
 * verdicts that diverged from replay when masking changed an asserted value. The Python twin is test_escape.py.
 */
import { spawnSync } from "node:child_process";
import http, { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Worker } from "node:worker_threads";
import { emit } from "@viewportai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { memoryFixtureStore } from "../../src/fixture.js";
import {
  outsideReplay,
  ReplayBlockedError,
  ReplaySession,
  uninstallReplay,
  withReplay,
} from "../../src/replay/index.js";
import { runCase } from "../../src/run/runner.js";

let port = 0;
let hits = 0;
let server: ReturnType<typeof createServer>;
beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const strict = (allowHosts: string[] = []) => new ReplaySession({ mode: "replay", allowHosts });
const curl = spawnSync("curl", ["--version"]).status === 0;

describe("session-less contexts while a strict scope is open", () => {
  it("blocks a timer armed before the scope, and counts it on the open strict session", async () => {
    const s = strict();
    let outcome: unknown;
    // Armed outside: its callback has no session, like a background poller or a library's keep-alive ping.
    setTimeout(() => {
      fetch(`http://localhost:${port}/`).then(
        () => {
          outcome = "reached the network";
        },
        (e: unknown) => {
          outcome = e;
        },
      );
    }, 10);
    const before = hits;
    await withReplay(s, () => sleep(80));
    expect(outcome).toBeInstanceOf(ReplayBlockedError);
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => [b.host, b.transport])).toEqual([["localhost", "fetch"]]);
  });

  it("blocks node:http from a session-less context too", async () => {
    const s = strict();
    let err: unknown;
    setTimeout(() => {
      http.get(`http://localhost:${port}/`).on("error", (e) => {
        err = e;
      });
    }, 10);
    await withReplay(s, () => sleep(80));
    expect(err).toBeInstanceOf(ReplayBlockedError);
    expect(s.blocked.map((b) => b.transport)).toEqual(["node:http"]);
  });

  it("lets session-less traffic through to a host some open strict session allows", async () => {
    const s = strict(["localhost"]);
    let status = 0;
    setTimeout(() => {
      void fetch(`http://localhost:${port}/`).then((r) => {
        status = r.status;
      });
    }, 10);
    await withReplay(s, () => sleep(120));
    expect(status).toBe(200);
    expect(s.blocked).toEqual([]);
  });

  it("never blocks the harness's own calls (outsideReplay), such as judges", async () => {
    const s = strict();
    const status = await withReplay(s, () =>
      outsideReplay(async () => (await fetch(`http://localhost:${port}/`)).status),
    );
    expect(status).toBe(200);
    expect(s.blocked).toEqual([]);
  });

  it("stops blocking once the last strict scope closes", async () => {
    await withReplay(strict(), () => sleep(1));
    expect((await fetch(`http://localhost:${port}/`)).status).toBe(200);
  });
});

describe("worker threads", () => {
  it("loads the socket guard in a worker created inside the scope and counts what it refuses", async () => {
    const s = strict();
    const before = hits;
    const result = await withReplay(s, async () => {
      const worker = new Worker(
        `const { parentPort } = require("node:worker_threads");
         fetch("http://localhost:${port}/").then(() => parentPort.postMessage("reached the network"), (e) => parentPort.postMessage(String(e.cause?.code ?? e.cause?.message ?? e)));`,
        { eval: true },
      );
      const message = await new Promise<string>((resolve) => worker.once("message", resolve));
      await worker.terminate();
      await sleep(20); // the guard's report crosses a BroadcastChannel
      return message;
    });
    expect(result).not.toBe("reached the network");
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => [b.host, b.transport])).toEqual([["localhost", "worker"]]);
  });

  it("leaves the user's own names alone in an eval worker", async () => {
    const result = await withReplay(strict(["localhost"]), async () => {
      // The guard runs in front of this code: it must not declare net, allow, connect or anything else here.
      const worker = new Worker(
        `const net = require("node:net"); const allow = 1; const connect = 2; const channel = 3; const loopback = 4;
         const { parentPort } = require("node:worker_threads");
         parentPort.postMessage(typeof net.connect + ":" + (allow + connect + channel + loopback));`,
        { eval: true },
      );
      const message = await new Promise<unknown>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      await worker.terminate();
      return message;
    });
    expect(result).toBe("function:10");
  });

  it("guards a worker started from a file too", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const file = join(mkdtempSync(join(tmpdir(), "vpe-worker-")), "w.mjs");
    writeFileSync(
      file,
      `import { parentPort } from "node:worker_threads";
fetch("http://localhost:${port}/").then(() => parentPort.postMessage("reached the network"), () => parentPort.postMessage("blocked"));`,
    );
    const s = strict();
    const before = hits;
    const result = await withReplay(s, async () => {
      const worker = new Worker(file);
      const message = await new Promise<string>((resolve) => worker.once("message", resolve));
      await worker.terminate();
      await sleep(20);
      return message;
    });
    expect(result).toBe("blocked");
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => b.transport)).toEqual(["worker"]);
  });

  it("lets a worker reach allowed hosts", async () => {
    const s = strict(["localhost"]);
    const result = await withReplay(s, async () => {
      const worker = new Worker(
        `const { parentPort } = require("node:worker_threads");
         fetch("http://localhost:${port}/").then((r) => parentPort.postMessage(r.status), (e) => parentPort.postMessage(String(e)));`,
        { eval: true },
      );
      const message = await new Promise<unknown>((resolve) => worker.once("message", resolve));
      await worker.terminate();
      return message;
    });
    expect(result).toBe(200);
  });
});

describe("child processes", () => {
  it("start with a blackhole proxy and NO_PROXY from allowHosts", async () => {
    const env = await withReplay(strict(["localhost", "*.svc.local"]), () =>
      spawnSync(
        process.execPath,
        ["-e", "console.log(process.env.http_proxy, process.env.HTTPS_PROXY, process.env.NO_PROXY)"],
        {
          encoding: "utf8",
        },
      ),
    );
    expect(env.stdout.trim()).toBe("http://127.0.0.1:9 http://127.0.0.1:9 localhost,127.0.0.1,::1,.svc.local");
    const outside = spawnSync(process.execPath, ["-e", "console.log(String(process.env.http_proxy))"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    expect(outside.stdout.trim()).toBe("undefined");
  });

  it("blocks and counts fetch in a Node child, which ignores proxy variables", async () => {
    const { execFile } = await import("node:child_process");
    const s = strict();
    const before = hits;
    const code = `fetch("http://localhost:${port}/").then(() => console.log("reached the network"), (e) => console.log("blocked", e.cause?.code ?? ""))`;
    const out = await withReplay(
      s,
      () =>
        new Promise<string>((resolve, reject) =>
          execFile(process.execPath, ["-e", code], (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))),
        ),
    );
    expect(out).toBe("blocked evals.replay_blocked");
    expect(hits).toBe(before);
    expect(s.blocked.map((b) => [b.host, b.port, b.transport])).toEqual([["localhost", port, "child process"]]);
  });

  it("keeps NODE_OPTIONS a child already had", async () => {
    const out = await withReplay(strict(), () =>
      spawnSync(process.execPath, ["-e", "console.log(process.env.NODE_OPTIONS)"], {
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=256" },
      }),
    );
    expect(out.stdout.trim()).toMatch(/^--max-old-space-size=256 --import=file:\/\/.+viewport-evals-guard-.+\.mjs$/);
  });

  it.skipIf(!curl)("stops curl, which honors proxy variables", async () => {
    const before = hits;
    const r = await withReplay(strict(), () =>
      spawnSync("curl", ["-s", "-o", "/dev/null", "--max-time", "5", `http://example.com:${port}/`]),
    );
    expect(r.status).not.toBe(0); // 7: could not connect to the (blackhole) proxy
    expect(hits).toBe(before);
  });
});

describe("the node:http proxy never outlives its scope", () => {
  it("refuses a provider request fired by a timer after the scope ended, without starting a proxy", async () => {
    const s = new ReplaySession({ mode: "record", hosts: ["127.0.0.1"] });
    const servers = () => process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
    let late: unknown;
    await withReplay(s, () => {
      setTimeout(() => {
        http.get(`http://127.0.0.1:${port}/late`).on("error", (e) => {
          late = e;
        });
      }, 30);
    });
    const listening = servers();
    await sleep(80);
    expect(late).toBeInstanceOf(ReplayBlockedError);
    expect((late as ReplayBlockedError).afterScope).toBe(true);
    expect((late as Error).message).toContain("after its replay scope ended");
    expect(servers()).toBe(listening);
    expect(s.exchanges).toEqual([]);
  });
});

describe("record judges what replay will see", () => {
  it("fails the record run when masking changes an asserted value, and warns", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarning);
    try {
      const c = { id: "stripe", input: "x", expect: { output: { contains: "sk_live_" + "51Habcdefghijklmnop" } } };
      const v = await runCase(
        { case: c, file: "/virtual/evals/stripe.yaml", index: 0 },
        {
          mode: "record",
          config: resolveConfig({
            agent: () => {
              emit({ type: "model_call", model: "m" });
              return "key sk_live_" + "51Habcdefghijklmnop";
            },
          }),
          store: memoryFixtureStore(),
          ci: false,
        },
      );
      expect(v.status).toBe("fail");
      await sleep(5);
      expect(warnings.join("\n")).toContain("case stripe: masking changed output in the stored trajectory");
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("masks a test key too (it unlocks test-mode data), so asserting on one fails in record with a warning", async () => {
    const key = `sk_test_${"51Habcdefghijklmnop"}`;
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarning);
    try {
      const c = { id: "stripe-test", input: "x", expect: { output: { contains: key } } };
      const v = await runCase(
        { case: c, file: "/virtual/evals/stripe-test.yaml", index: 0 },
        {
          mode: "record",
          config: resolveConfig({
            agent: () => {
              emit({ type: "model_call", model: "m" });
              return `key ${key}`;
            },
          }),
          store: memoryFixtureStore(),
          ci: false,
        },
      );
      expect(v.status).toBe("fail");
      await sleep(5);
      expect(warnings.join("\n")).toContain("case stripe-test: masking changed output in the stored trajectory");
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("leaves a placeholder key readable, so a docs-style run passes in record and replay alike", async () => {
    const c = { id: "stripe-test", input: "x", expect: { output: { contains: "sk_test_xxxxxxxxxxxxxxxx" } } };
    const v = await runCase(
      { case: c, file: "/virtual/evals/stripe-test.yaml", index: 0 },
      {
        mode: "record",
        config: resolveConfig({
          agent: () => {
            emit({ type: "model_call", model: "m" });
            return "key sk_test_xxxxxxxxxxxxxxxx";
          },
        }),
        store: memoryFixtureStore(),
        ci: false,
      },
    );
    expect(v.status).toBe("pass");
  });
});
