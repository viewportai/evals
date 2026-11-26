import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseRange, type ResultsServer, startResultsServer } from "../../src/report/results/index.js";
import { cli } from "../cli/helpers.js";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function get(port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Reply> {
  return new Promise((done, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** A raw request line, for targets and headers `http.request` would normalize. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((done, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.end(text));
    const chunks: Buffer[] = [];
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

const TRAJ = `${JSON.stringify({ id: "trj_1" })}\n${JSON.stringify({ type: "tool_call", id: "evt_1" })}\n`;

function fixture(): { dir: string; outside: string; bundle: string } {
  const base = mkdtempSync(join(tmpdir(), "vpe-serve-"));
  const dir = join(base, "runs");
  const caseDir = join(dir, "evr_A", "cases", "c1");
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(join(dir, "index.json"), '{"items":[]}\n');
  writeFileSync(join(dir, ".index.lock"), "{}");
  writeFileSync(join(dir, "evr_A", "run.json"), '{"id":"evr_A"}\n');
  writeFileSync(join(dir, "evr_A", ".run.json.1.abcd.tmp"), "partial");
  writeFileSync(join(dir, "evr_A", "run.html"), "<script>alert(1)</script>");
  writeFileSync(join(dir, "evr_A", "evil.json"), "{}");
  writeFileSync(join(caseDir, "attempt-1.trajectory.jsonl"), TRAJ);
  writeFileSync(join(caseDir, "verdict.json"), '{"id":"c1"}\n');
  const outside = join(base, "secret");
  mkdirSync(join(outside, "cases", "c1"), { recursive: true });
  writeFileSync(join(outside, "run.json"), '{"secret":true}\n');
  writeFileSync(join(outside, "cases", "c1", "verdict.json"), '{"secret":true}\n');
  symlinkSync(outside, join(dir, "evr_OUT")); // a run dir that is a symlink out of the results dir
  symlinkSync(join(outside, "run.json"), join(dir, "evr_A", "report.json")); // a file symlink out
  symlinkSync(join(caseDir, "verdict.json"), join(dir, "evr_A", "index.json")); // a symlink that stays inside
  const bundle = join(base, "bundle");
  mkdirSync(join(bundle, "assets"), { recursive: true });
  writeFileSync(join(bundle, "index.html"), "<!doctype html><title>viewer</title>");
  writeFileSync(join(bundle, "assets", "app.js"), "console.log(1)");
  writeFileSync(join(bundle, ".env"), "SECRET=1");
  symlinkSync(join(outside, "run.json"), join(bundle, "assets", "leak.json"));
  return { dir, outside, bundle };
}

let servers: ResultsServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});
async function serve(options: { dir: string; bundle?: string }): Promise<ResultsServer> {
  const s = await startResultsServer({ ...options, port: 0 });
  servers.push(s);
  return s;
}

describe("viewport-evals ui server", () => {
  it("serves layout JSON and JSONL with strict headers", async () => {
    const { dir } = fixture();
    const { port, url } = await serve({ dir });
    expect(url).toBe(`http://127.0.0.1:${port}/`);
    const index = await get(port, "/results/index.json");
    expect(index.status).toBe(200);
    expect(index.body).toBe('{"items":[]}\n');
    expect(index.headers).toMatchObject({
      "content-type": "application/json",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; sandbox",
      "accept-ranges": "bytes",
    });
    const traj = await get(port, "/results/evr_A/cases/c1/attempt-1.trajectory.jsonl");
    expect(traj).toMatchObject({ status: 200, body: TRAJ });
    expect(traj.headers["content-type"]).toBe("application/x-ndjson");
    expect((await get(port, "/results/evr_A/index.json")).body).toBe('{"id":"c1"}\n'); // symlink inside: fine
    const head = await get(port, "/results/evr_A/run.json", {}, "HEAD");
    expect(head).toMatchObject({ status: 200, body: "" });
    expect(head.headers["content-length"]).toBe("15");
  });

  it("refuses traversal, dotfiles, HTML, unknown names and symlinks out", async () => {
    const { dir } = fixture();
    const { port } = await serve({ dir });
    for (const path of [
      "/results/../runs/index.json",
      "/results/%2e%2e/secret/run.json",
      "/results/evr_A/../index.json",
      "/results/.index.lock",
      "/results/evr_A/.run.json.1.abcd.tmp",
      "/results/evr_A/run.html",
      "/results/evr_A/evil.json",
      "/results/evr_OUT/run.json",
      "/results/evr_OUT/cases/c1/verdict.json",
      "/results/evr_A/report.json",
      "/results/",
      "/results/nope/run.json",
    ]) {
      const r = await get(port, path);
      expect([r.status, path]).toEqual([404, path]);
      expect(r.headers["content-type"]).toBe("application/json");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.body).not.toContain("secret");
    }
    for (const path of ["/results/evr_A%2frun.json", "/results/%5c..%5crun.json", "/results//index.json", "/%ff"])
      expect([(await get(port, path)).status, path]).toEqual([400, path]);
    // Raw targets a client would normalize.
    expect(
      await raw(
        port,
        `GET /results/../../secret/run.json HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      ),
    ).toMatch(/^HTTP\/1\.1 404/);
    expect(
      await raw(
        port,
        `GET http://evil.test/results/index.json HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      ),
    ).toMatch(/^HTTP\/1\.1 400/);
  });

  it("checks the Host header and the method", async () => {
    const { dir } = fixture();
    const { port } = await serve({ dir });
    expect((await get(port, "/results/index.json", { Host: "evil.test" })).status).toBe(403);
    expect((await get(port, "/results/index.json", { Host: `evil.test:${port}` })).status).toBe(403);
    expect((await get(port, "/results/index.json", { Host: "127.0.0.1:1" })).status).toBe(403);
    expect((await get(port, "/results/index.json", { Host: `LOCALHOST:${port}` })).status).toBe(200);
    // Whitespace around a field value is not part of it (RFC 9110 5.5): both languages read the same Host. A bad
    // target is answered 400 once the Host passes, 403 when it does not.
    for (const pad of [" ", "\t", " \t "])
      expect(
        await raw(port, `GET /%ff HTTP/1.1\r\nHost:${pad}127.0.0.1:${port}${pad}\r\nConnection: close\r\n\r\n`),
      ).toMatch(/^HTTP\/1\.1 400/);
    expect(await raw(port, `GET /%ff HTTP/1.1\r\nHost: 127.0.0.1 :${port}\r\nConnection: close\r\n\r\n`)).toMatch(
      /^HTTP\/1\.1 403/,
    );
    expect(await raw(port, "GET /results/index.json HTTP/1.0\r\n\r\n")).toMatch(/^HTTP\/1\.1 403/);
    const post = await get(port, "/results/index.json", {}, "POST");
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
  });

  it("answers Range requests on JSONL from the last byte a reader had", async () => {
    const { dir } = fixture();
    const { port } = await serve({ dir });
    const path = "/results/evr_A/cases/c1/attempt-1.trajectory.jsonl";
    const first = TRAJ.indexOf("\n") + 1;
    const tail = await get(port, path, { Range: `bytes=${first}-` });
    expect(tail.status).toBe(206);
    expect(tail.body).toBe(TRAJ.slice(first));
    expect(tail.headers["content-range"]).toBe(`bytes ${first}-${TRAJ.length - 1}/${TRAJ.length}`);
    expect(tail.headers["content-type"]).toBe("application/x-ndjson");
    const done = await get(port, path, { Range: `bytes=${TRAJ.length}-` });
    expect(done.status).toBe(416);
    expect(done.headers["content-range"]).toBe(`bytes */${TRAJ.length}`);
    expect((await get(port, path, { Range: "bytes=-5" })).body).toBe(TRAJ.slice(-5));
    expect((await get(port, path, { Range: "bytes=0-3" })).body).toBe(TRAJ.slice(0, 4));
    const ignored = await get(port, path, { Range: "bytes=0-1,4-5" });
    expect(ignored).toMatchObject({ status: 200, body: TRAJ });
  });

  it("parses ranges like RFC 9110", () => {
    expect(parseRange(undefined, 10)).toBeUndefined();
    expect(parseRange("bytes=2-", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange("bytes=2-100", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=-30", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-", 0)).toBe("unsatisfiable");
    expect(parseRange("bytes=5-2", 10)).toBeUndefined();
    expect(parseRange("bytes=-", 10)).toBeUndefined();
    expect(parseRange("items=0-1", 10)).toBeUndefined();
  });

  it("serves a placeholder page that lists runs, escaped", async () => {
    const { dir } = fixture();
    writeFileSync(
      join(dir, "index.json"),
      JSON.stringify({
        $schema: "https://getviewport.com/schemas/evals/index/v1.json",
        kind: "runs",
        page: 0,
        pages: 1,
        items: [
          {
            id: "evr_A",
            path: "evr_A/run.json",
            status: "<img src=x onerror=alert(1)>",
            started_at: "2026-11-25T00:00:00.000Z",
            mode: "replay",
            language: "python",
            counts: { pass: 2, fail: 1 },
          },
        ],
      }),
    );
    const { port } = await serve({ dir });
    const page = await get(port, "/");
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(page.body).toContain('href="/results/evr_A/run.json"');
    expect(page.body).toContain("2 pass, 1 fail");
    expect(page.body).not.toContain("<img");
    expect(page.body).not.toContain("<script");
    expect((await get(port, "/runs/evr_A")).body).toContain("Viewport Evals results"); // every path is the shell
    expect((await get(port, "/_viewer/app.js")).status).toBe(404); // no bundle, no viewer files
  });

  it("serves a viewer bundle from its own path, never its dotfiles or symlinks out", async () => {
    const { dir, bundle } = fixture();
    const { port } = await serve({ dir, bundle });
    const index = await get(port, "/");
    expect(index).toMatchObject({ status: 200, body: "<!doctype html><title>viewer</title>" });
    expect(index.headers["content-security-policy"]).toContain("script-src 'self'");
    expect((await get(port, "/runs/evr_A/cases/c1")).body).toContain("<title>viewer</title>"); // client route
    expect((await get(port, "/assets/app.js")).body).toContain("<title>viewer</title>"); // not a viewer path
    const js = await get(port, "/_viewer/assets/app.js");
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(js.headers["cache-control"]).toBe("public, max-age=3600");
    for (const path of ["/_viewer/.env", "/_viewer/assets/leak.json", "/_viewer/assets/../../secret/run.json"])
      expect((await get(port, path)).status, path).toBe(404);
    expect((await get(port, "/_viewer/")).status).toBe(404);
    expect((await get(port, "/_viewer/index.html")).body).toContain("<title>viewer</title>");
    expect((await get(port, "/.env")).body).toContain("<title>viewer</title>"); // the shell, never the file
    expect((await get(port, "/results/index.json")).headers["content-type"]).toBe("application/json");
  });

  it("runs as viewport-evals ui until aborted", async () => {
    const { dir, bundle } = fixture();
    const ac = new AbortController();
    const out: string[] = [];
    const done = cli(["ui", dir, "--port", "0", "--bundle", bundle], dir, {
      signal: ac.signal,
      stdout: { write: (s: string) => out.push(s) },
    });
    await expect.poll(() => out.join("")).toMatch(/Viewport Evals results: http:\/\/127\.0\.0\.1:\d+\//);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(out.join(""))?.[1]);
    expect((await get(port, "/results/index.json")).status).toBe(200);
    ac.abort();
    expect((await done).code).toBe(0);

    expect((await cli(["ui", "--port", "70000"], dir)).err).toMatch(/--port must be 0 to 65535/);
    expect((await cli(["ui", "--bundle", dir], dir)).err).toMatch(/--bundle: no index\.html/);
    expect((await cli(["ui", "a", "b"], dir)).err).toMatch(/unexpected argument "b"/);
    expect((await cli(["ui", "--help"], dir)).out).toMatch(/^Usage: viewport-evals ui/);
    const taken = await serve({ dir });
    expect((await cli(["ui", dir, "--port", String(taken.port)], dir)).err).toMatch(/port \d+ is in use/);
  });
});
