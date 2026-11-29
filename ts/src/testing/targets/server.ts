/**
 * Serve a Script over real HTTP on 127.0.0.1, for clients that cannot take a `fetch` (a CLI child process such as
 * the Claude Agent SDK's) and for record and replay tests that must go through the network layer.
 *
 * A request must name the server by a loopback Host (`127.0.0.1:<port>` or `localhost:<port>`), as the replay proxy
 * requires, so a DNS-rebinding page cannot drive it. There is no path token: recorded paths stay the same across runs,
 * so another local process can still call it while it runs (CHANGELOG known limits). Python's `ScriptServer` matches.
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

const forbidden = {
  type: "error",
  error: { type: "permission_error", message: "the script server answers only a loopback Host naming its port" },
};

/** Start a server that answers Anthropic and OpenAI API requests from `script`. Close it when done. */
export async function serveScript(script: Script): Promise<ScriptServer> {
  const handle = scriptFetch(script);
  let port = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const host = (req.headers.host ?? "").toLowerCase();
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify(forbidden));
        return;
      }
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
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
