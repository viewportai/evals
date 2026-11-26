/** A local stand-in for a model provider: no network, no API keys. */

import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface FakeUpstream {
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** Every request that reached the server, in arrival order. */
  seen: SeenRequest[];
  close(): Promise<void>;
}

export const SSE_EVENTS = [
  { event: "message_start", data: '{"type":"message_start"}' },
  { event: "content_block_delta", data: '{"type":"content_block_delta","delta":{"text":"Hel"}}' },
  { event: "content_block_delta", data: '{"type":"content_block_delta","delta":{"text":"lo"}}' },
  { event: "message_stop", data: '{"type":"message_stop"}' },
];

/**
 * Routes:
 * - `POST /v1/chat`: JSON `{ n, echo }`, where `n` counts calls and `echo` is the request body.
 * - `POST /v1/stream`: `text/event-stream` with `SSE_EVENTS`, written in separate chunks.
 * - `GET /v1/text`: `text/plain`.
 * - `POST /v1/flaky`: 503 the first time, then 200.
 * - `POST /v1/secret`: echoes an API key in the response.
 * - anything else: 404 JSON.
 */
export async function startFakeUpstream(): Promise<FakeUpstream> {
  const seen: SeenRequest[] = [];
  let n = 0;
  let flaky = 0;
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      const path = req.url ?? "/";
      seen.push({ method: req.method ?? "GET", path, headers: req.headers, body });
      if (path.startsWith("/v1/chat")) {
        n++;
        let echo: unknown = body;
        try {
          echo = JSON.parse(body);
        } catch {
          // plain text echo
        }
        res.writeHead(200, { "content-type": "application/json", "x-request-id": `req_${n}` });
        res.end(JSON.stringify({ n, echo }));
      } else if (path === "/v1/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        let i = 0;
        const tick = (): void => {
          const e = SSE_EVENTS[i++];
          if (e === undefined) {
            res.end();
            return;
          }
          res.write(`event: ${e.event}\ndata: ${e.data}\n\n`);
          setTimeout(tick, 1);
        };
        tick();
      } else if (path === "/v1/text") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("just text");
      } else if (path === "/v1/flaky") {
        flaky++;
        res.writeHead(flaky === 1 ? 503 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ attempt: flaky }));
      } else if (path === "/v1/secret") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ leaked: "use sk-proj-" + "ABCDEFGHIJKLMNOPQRSTUVWX please" }));
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
