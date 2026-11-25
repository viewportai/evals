/**
 * Serve a Script over real HTTP on 127.0.0.1, for clients that cannot take a `fetch` (a CLI child process such as
 * the Claude Agent SDK's) and for record and replay tests that must go through the network layer.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { Script } from "../script.js";
import { scriptFetch } from "./http.js";

export interface ScriptServer {
  /** `http://127.0.0.1:<port>`: use as `ANTHROPIC_BASE_URL`, or as `baseURL` (add `/v1` for OpenAI). */
  readonly url: string;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

/** Start a server that answers Anthropic and OpenAI API requests from `script`. Close it when done. */
export async function serveScript(script: Script): Promise<ScriptServer> {
  const handle = scriptFetch(script);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const body = await readBody(req);
        const response = await handle(`http://127.0.0.1${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers: { "content-type": "application/json" },
          ...(body.length ? { body } : {}),
        });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) Readable.fromWeb(response.body as import("node:stream/web").ReadableStream).pipe(res);
        else res.end();
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: String(err) } }));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
