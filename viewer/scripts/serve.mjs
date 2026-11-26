#!/usr/bin/env node
/**
 * Serves the prebuilt viewer next to a results directory, the way `viewport-evals ui` does:
 *
 *   /_viewer/*     the static bundle (dist/app)
 *   /results/*     the results directory, read-only (scripts/handler.mjs)
 *   anything else  dist/app/index.html, so the viewer's routes deep-link
 *
 *   node scripts/serve.mjs [--dir fixtures/results] [--port 7073] [--live]
 *
 * Binds 127.0.0.1 and checks the Host header (DNS rebinding).
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createHandler } from "./handler.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    dir: { type: "string", default: join(here, "..", "fixtures", "results") },
    port: { type: "string", default: "7073" },
    live: { type: "boolean", default: false },
  },
});
const app = realpathSync(join(here, "..", "dist", "app"));
if (!existsSync(join(app, "index.html"))) {
  console.error("dist/app is missing: run `pnpm build:app` first");
  process.exit(1);
}
const port = Number(values.port);
const results = createHandler({ resultsDir: resolve(values.dir), live: values.live });

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ALLOWED_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

createServer((req, res) => {
  if (!ALLOWED_HOSTS.has(req.headers.host ?? "")) {
    res.writeHead(421, { "Content-Type": "text/plain" });
    return res.end("misdirected request");
  }
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path.startsWith("/results/")) return results(req, res);
  const common = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  if (path.startsWith("/_viewer/")) {
    const file = resolve(app, `.${path.slice("/_viewer".length)}`);
    if (file.startsWith(app + sep) && existsSync(file) && statSync(file).isFile()) {
      const immutable = path.startsWith("/_viewer/assets/");
      res.writeHead(200, {
        ...common,
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      });
      return res.end(readFileSync(file));
    }
    res.writeHead(404, { ...common, "Content-Type": "text/plain" });
    return res.end("not found");
  }
  res.writeHead(200, {
    ...common,
    "Content-Type": TYPES[".html"],
    "Content-Security-Policy": CSP,
    "Cache-Control": "no-cache",
  });
  res.end(readFileSync(join(app, "index.html")));
}).listen(port, "127.0.0.1", () => {
  console.log(`Viewport Evals viewer  http://127.0.0.1:${port}/`);
  console.log(`  results  ${resolve(values.dir)}${values.live ? "  (live fixture on)" : ""}`);
});
