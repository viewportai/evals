/**
 * Serves a results directory read-only by the rules in console/DESIGN.md 7.2 and evals/DESIGN.md 20.10. Reference
 * for `viewport-evals ui` (TS and Python) and Console:
 *   - GET and HEAD only; only `*.json` and `*.jsonl`; no dotfiles or dot segments
 *   - each path resolved with realpath and refused if outside the dir (no symlink escape)
 *   - `application/json` / `application/x-ndjson`, `X-Content-Type-Options: nosniff`, never HTML
 *   - `Range: bytes=<start>-[<end>]` with 206, and 416 with `Content-Range: bytes * /<size>`
 * Node stdlib only. `live: true` makes the running fixture's trajectory grow over time (dev only).
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TYPES = { ".json": "application/json; charset=utf-8", ".jsonl": "application/x-ndjson; charset=utf-8" };
const LIVE_PATH = "evr_01JDR9P2D7F4G6J8K0N3Q5S7VW/cases/refund-over-limit/attempt-1.trajectory.jsonl";
const LIVE_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "live", "refund-over-limit.jsonl");

/** @param {{ resultsDir: string, prefix?: string, live?: boolean, lineMs?: number }} opts */
export function createHandler({ resultsDir, prefix = "/results/", live = false, lineMs = 1500 }) {
  const root = realpathSync(resultsDir);
  const started = Date.now();

  /** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
  return function handle(req, res) {
    const send = (status, body = "", headers = {}) => {
      res.writeHead(status, {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        ...headers,
      });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "method not allowed", { Allow: "GET, HEAD" });
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith(prefix)) return send(404, "not found");
    let rel;
    try {
      rel = decodeURIComponent(url.pathname.slice(prefix.length));
    } catch {
      return send(400, "bad path");
    }
    const segs = rel.split("/");
    if (rel === "" || rel.includes("\\") || rel.includes("\0") || segs.some((s) => s === "" || s.startsWith(".")))
      return send(404, "not found");
    const ext = rel.endsWith(".jsonl") ? ".jsonl" : rel.endsWith(".json") ? ".json" : undefined;
    if (!ext) return send(404, "not found");

    let body;
    if (live && rel === LIVE_PATH) {
      body = growing(started, lineMs);
    } else {
      let real;
      try {
        real = realpathSync(join(root, ...segs));
      } catch {
        return send(404, "not found");
      }
      if (!real.startsWith(root + sep) || !statSync(real).isFile()) return send(404, "not found");
      body = readFileSync(real);
    }

    const headers = { "Content-Type": TYPES[ext], "Accept-Ranges": "bytes" };
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) return send(416, "", { ...headers, "Content-Range": `bytes */${body.length}` });
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
      if (start >= body.length || end < start)
        return send(416, "", { ...headers, "Content-Range": `bytes */${body.length}` });
      res.writeHead(206, {
        ...headers,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Content-Range": `bytes ${start}-${end}/${body.length}`,
        "Content-Length": end - start + 1,
      });
      return res.end(req.method === "HEAD" ? undefined : body.subarray(start, end + 1));
    }
    res.writeHead(200, {
      ...headers,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Content-Length": body.length,
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}

/**
 * The running fixture's trajectory as it would look `now`: the header plus one more event every `lineMs`, with the
 * next line half written. Starts over when the stream runs out, as a new attempt would.
 */
function growing(started, lineMs) {
  const lines = readFileSync(LIVE_SOURCE, "utf8").split("\n").filter(Boolean);
  const events = lines.length - 1;
  const cycle = events + 4;
  const k = Math.floor((Date.now() - started) / lineMs) % cycle;
  const shown = Math.min(events, 3 + k);
  const next = lines[1 + shown];
  const text = `${lines.slice(0, 1 + shown).join("\n")}\n${next ? next.slice(0, Math.floor(next.length / 2)) : ""}`;
  return Buffer.from(text, "utf8");
}
