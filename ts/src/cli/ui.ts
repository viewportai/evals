/** `viewport-evals ui [dir]`: serve a results directory to the viewer on 127.0.0.1, read-only. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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
  --config <path>   viewport.config.{ts,mts,js,mjs}
`;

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
    `Viewport Evals results: ${server.url}\nserving ${relative(io.cwd, dir) || "."} (read-only, ctrl+c to stop)\n`,
  );
  if (values.open) openBrowser(server.url);
  await new Promise<void>((done) => {
    if (!io.signal || io.signal.aborted) return done();
    io.signal.addEventListener("abort", () => done(), { once: true });
  });
  await server.close();
  return EXIT.ok;
}
