/** `viewport-evals ui [dir]`: serve a results directory to the viewer on 127.0.0.1, read-only. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { showPath } from "../paths.js";
import { DEFAULT_UI_PORT, startResultsServer } from "../report/results/server.js";
import { parse } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";
import { resultsDirOf } from "./results.js";

export const UI_HELP = `Usage: viewport-evals ui [dir] [options]

Serve a results directory (default: the config's resultsDir, .viewport/evals/runs) to the viewer at
http://127.0.0.1:${DEFAULT_UI_PORT}/. Read-only and reachable from this machine only. Runs until ctrl+c.

Options:
  --port <n>        port (default ${DEFAULT_UI_PORT}; 0 picks a free one)
  --open            open the viewer in the browser
  --bundle <dir>    serve this viewer build: its index.html for every route, its files under /_viewer/
                    (default: the viewer shipped in this package)
  --config <path>   viewport.config.{ts,mts,js,mjs}
`;

/**
 * Printed when no viewer ships with this install: a source checkout before `make build-dist`, or a package vendored
 * from git (the bundle is gitignored build output). Says how to build it and how to point at one.
 */
export const NO_BUNDLE_HINT = [
  "viewport-evals ui: no viewer bundle in this install (a source checkout or a git install that skipped the build), so it serves a plain run list.",
  "  Build it in the evals checkout: make build-dist (or: cd viewer && corepack pnpm run build && node ../scripts/copy-viewer.mjs)",
  "  Or serve a built viewer: viewport-evals ui --bundle <dir> (a directory with index.html, such as evals/viewer/dist/app)",
  "",
].join("\n");

/**
 * The viewer bundle shipped in the npm package (`viewer/` next to its package.json), or undefined when this install
 * has none. Walks up from `from` to the nearest package.json, so it works from `src/` and from any `dist/` chunk.
 */
export function shippedBundle(from: string = dirname(fileURLToPath(import.meta.url))): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) {
      const bundle = join(dir, "viewer");
      return existsSync(join(bundle, "index.html")) ? bundle : undefined;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Open `url` with the platform's opener, detached. Failures are ignored: the URL is printed anyway. */
export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // no opener on this machine
  }
}

export async function uiCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    port: { type: "string" },
    open: { type: "boolean" },
    bundle: { type: "string" },
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.stdout.write(UI_HELP);
    return EXIT.ok;
  }
  if (positionals.length > 1) throw new UsageError(`unexpected argument "${positionals[1]}"`);
  let port = DEFAULT_UI_PORT;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535)
      throw new UsageError(`--port must be 0 to 65535, got "${values.port}"`);
  }
  let bundle: string | undefined;
  if (values.bundle !== undefined) {
    bundle = resolve(io.cwd, values.bundle);
    if (!existsSync(join(bundle, "index.html"))) throw new UsageError(`--bundle: no index.html in ${bundle}`);
  } else {
    bundle = shippedBundle();
    if (bundle === undefined) io.stderr.write(NO_BUNDLE_HINT);
  }
  const dir = await resultsDirOf(positionals[0], values.config, io);
  let server: Awaited<ReturnType<typeof startResultsServer>>;
  try {
    server = await startResultsServer({ dir, port, ...(bundle ? { bundle } : {}) });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE")
      throw new UsageError(`port ${port} is in use; pass --port <n> (0 picks a free one)`);
    throw err;
  }
  io.stdout.write(
    `Viewport Evals results: ${server.url}\nserving ${showPath(dir, io.cwd)} (read-only, ctrl+c to stop)\n`,
  );
  if (values.open) openBrowser(server.url);
  await new Promise<void>((done) => {
    if (!io.signal || io.signal.aborted) return done();
    io.signal.addEventListener("abort", () => done(), { once: true });
  });
  await server.close();
  return EXIT.ok;
}
