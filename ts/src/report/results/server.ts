/**
 * The static server behind `viewport-evals ui` (DESIGN 20.7, 20.10). The results directory is the API; this serves
 * it read-only under `/results/`, the viewer bundle's files under `/_viewer/`, and the viewer's `index.html` (or a
 * placeholder page without a bundle) for every other path, so client-side routes load the app.
 *
 * Serving rules (shared with Console and the Python server):
 * - Binds 127.0.0.1 only and checks the Host header (`127.0.0.1:<port>` or `localhost:<port>`), so a DNS
 *   rebinding page cannot read results.
 * - Under `/results/`: only the layout's `*.json` / `*.jsonl` names (never HTML or script, never a dotfile, the
 *   lock or a temp file), `application/json` or `application/x-ndjson`, `X-Content-Type-Options: nosniff`, a
 *   sandboxing CSP, `Cache-Control: no-store`, single-range `Range` requests for live trajectory tails.
 * - Every file is opened by its real path and refused when that is outside the served directory (no symlinks out).
 * - GET and HEAD only.
 */
import { open, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { isWithin, samePath } from "../../paths.js";
import { readRunsIndex } from "./indexes.js";
import { isResultsPath, resultsContentType } from "./layout.js";

export const DEFAULT_UI_PORT = 7073;
export const RESULTS_PREFIX = "/results/";
/** The viewer bundle's files are served under `/_viewer/`; its `index.html` references them there. */
export const VIEWER_PREFIX = "/_viewer/";
const VIEWER_SEGMENT = "_viewer";

export interface ResultsServerOptions {
  /** The results directory. It may not exist yet. */
  dir: string;
  /** Default 7073; 0 picks a free port. */
  port?: number;
  /** A viewer build (a directory with `index.html`), served at `/`. Default: a placeholder page. */
  bundle?: string;
}

export interface ResultsServer {
  readonly url: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;
const DATA_CSP = "default-src 'none'; sandbox";
const BUNDLE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const BUNDLE_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

/** The real path of `rel` under `root` when it is a regular file inside `root` (after resolving symlinks). */
export async function containedFile(root: string, rel: string): Promise<string | undefined> {
  try {
    const realRoot = await realpath(root);
    const real = await realpath(join(realRoot, ...rel.split("/")));
    if (samePath(realRoot, real) || !isWithin(realRoot, real)) return undefined;
    return (await stat(real)).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** A single `bytes=` range over `size` bytes: the span, `"unsatisfiable"`, or undefined to ignore the header. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | undefined {
  if (header === undefined) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== "" && Number(m[2]) < start) return undefined; // invalid: ignore the header
  if (start >= size) return "unsatisfiable";
  return { start, end: m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1) };
}

/** Decoded path segments of a request target, or undefined for anything malformed or unsafe. */
function segmentsOf(target: string | undefined): string[] | undefined {
  if (target === undefined || !target.startsWith("/")) return undefined;
  const path = target.split("?", 1)[0] as string;
  const out: string[] = [];
  for (const raw of path.slice(1).split("/")) {
    let s: string;
    try {
      s = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (s.includes("/") || s.includes("\\") || s.includes("\0")) return undefined;
    out.push(s);
  }
  // Only the last segment may be empty (a trailing slash): `//x` and `a//b` are malformed.
  return out.slice(0, -1).includes("") ? undefined : out;
}

function send(res: ServerResponse, status: number, headers: Record<string, string | number>, body?: string): void {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(res.req.method === "HEAD" ? undefined : body);
}

function fail(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  const body = `${JSON.stringify({ error })}\n`;
  send(
    res,
    status,
    {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "Content-Security-Policy": DATA_CSP,
      ...headers,
    },
    body,
  );
}

async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  headers: Record<string, string>,
): Promise<void> {
  const handle = await open(path, "r");
  let streaming = false;
  try {
    const { size, mtime } = await handle.stat();
    const base = { ...headers, "Accept-Ranges": "bytes", "Last-Modified": mtime.toUTCString() };
    const range = parseRange(req.headers.range, size);
    if (range === "unsatisfiable")
      return fail(res, 416, "range_not_satisfiable", { "Content-Range": `bytes */${size}` });
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const length = size === 0 ? 0 : end - start + 1;
    const head: Record<string, string | number> = { ...base, "Content-Length": length };
    if (range) head["Content-Range"] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range ? 206 : 200, { ...BASE_HEADERS, ...head });
    if (req.method === "HEAD" || length === 0) {
      res.end();
      return;
    }
    streaming = true;
    const stream = handle.createReadStream({ start, end, autoClose: true });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  } finally {
    if (!streaming) await handle.close();
  }
}

const escapeHtml = (s: unknown): string => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page served at `/` when no viewer bundle is available: the newest runs, linking to their JSON. */
export function placeholderPage(dir: string): string {
  const runs = (readRunsIndex(dir) ?? []).slice(0, 50);
  const rows = runs
    .map((r) => {
      const counts =
        r.counts && typeof r.counts === "object"
          ? Object.entries(r.counts as Record<string, number>)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => `${n} ${k}`)
              .join(", ")
          : "";
      const href = `${RESULTS_PREFIX}${encodeURI(String(r.path))}`;
      return `<tr><td>${escapeHtml(r.status)}</td><td><a href="${escapeHtml(href)}">${escapeHtml(r.id)}</a></td><td>${escapeHtml(r.mode)}</td><td>${escapeHtml(r.language)}</td><td>${escapeHtml(r.started_at)}</td><td>${escapeHtml(counts)}</td></tr>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Viewport Evals results</title>
<style>
:root { color-scheme: light dark; --fg: #1a1a1a; --muted: #666; --bg: #fff; --line: #e4e4e4; }
@media (prefers-color-scheme: dark) { :root { --fg: #ececec; --muted: #9a9a9a; --bg: #141414; --line: #2c2c2c; } }
body { margin: 0; padding: 32px 16px; font: 14px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
main { max-width: 960px; margin: 0 auto; }
h1 { font-size: 20px; margin: 0 0 8px; }
p { color: var(--muted); margin: 0 0 24px; }
code { font: 13px ui-monospace, monospace; }
.table { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); white-space: nowrap; }
th { color: var(--muted); font-weight: 500; }
a { color: inherit; }
</style>
</head>
<body>
<main>
<h1>Viewport Evals results</h1>
<p>The viewer is not bundled with this build. Run files are served read-only under <code>${RESULTS_PREFIX}</code>; start with <a href="${RESULTS_PREFIX}index.json"><code>${RESULTS_PREFIX}index.json</code></a>, or pass <code>--bundle &lt;dir&gt;</code> to serve a viewer build.</p>
${runs.length ? `<div class="table"><table>\n<tr><th>Status</th><th>Run</th><th>Mode</th><th>Language</th><th>Started</th><th>Cases</th></tr>\n${rows}\n</table></div>` : "<p>No runs yet. Run <code>viewport-evals run</code> and refresh.</p>"}
</main>
</body>
</html>
`;
}

/** The request handler, for hosts that run their own `http.Server`. `port()` is the port the Host must name. */
export function resultsHandler(options: {
  dir: string;
  bundle?: string;
  port: () => number;
}): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    handle(req, res, options).catch(() => {
      if (!res.headersSent) fail(res, 500, "internal");
      else res.destroy();
    });
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: { dir: string; bundle?: string; port: () => number },
): Promise<void> {
  const port = options.port();
  const host = (req.headers.host ?? "").toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return fail(res, 403, "forbidden_host");
  if (req.method !== "GET" && req.method !== "HEAD")
    return fail(res, 405, "method_not_allowed", { Allow: "GET, HEAD" });
  const segments = segmentsOf(req.url);
  if (!segments) return fail(res, 400, "bad_request");

  if (segments[0] === "results") {
    const rel = segments.slice(1).join("/");
    const file = isResultsPath(rel) ? await containedFile(options.dir, rel) : undefined;
    if (!file) return fail(res, 404, "not_found");
    return sendFile(req, res, file, {
      "Content-Type": resultsContentType(rel),
      "Cache-Control": "no-store",
      "Content-Security-Policy": DATA_CSP,
    });
  }

  if (segments[0] === VIEWER_SEGMENT) {
    // The viewer's own files: only a bundle's, only known types, never a dotfile or a symlink out.
    const rel = segments.slice(1).join("/");
    const type = BUNDLE_TYPES[extname(rel).toLowerCase()];
    const safe = rel !== "" && !segments.slice(1).some((s) => s === "" || s.startsWith("."));
    const file = options.bundle !== undefined && safe && type ? await containedFile(options.bundle, rel) : undefined;
    if (!file || !type) return fail(res, 404, "not_found");
    return sendFile(req, res, file, {
      "Content-Type": type,
      "Cache-Control": "public, max-age=3600",
      "Content-Security-Policy": BUNDLE_CSP,
    });
  }

  // Every other path is the app shell: the viewer routes on the client.
  if (options.bundle === undefined) {
    const body = placeholderPage(options.dir);
    return send(
      res,
      200,
      {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store",
        "Content-Security-Policy": PAGE_CSP,
      },
      body,
    );
  }
  const index = await containedFile(options.bundle, "index.html");
  if (!index) return fail(res, 404, "not_found");
  return sendFile(req, res, index, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "Content-Security-Policy": BUNDLE_CSP,
  });
}

/** Serve `dir` (and the bundle) on 127.0.0.1. Rejects when the port is taken. */
export async function startResultsServer(options: ResultsServerOptions): Promise<ResultsServer> {
  let port = options.port ?? DEFAULT_UI_PORT;
  const server = createServer(
    resultsHandler({ dir: options.dir, ...(options.bundle ? { bundle: options.bundle } : {}), port: () => port }),
  );
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      done();
    });
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    server,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
