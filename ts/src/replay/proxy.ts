/**
 * A local replay proxy for agent stacks that call providers from a child process (the Claude Agent SDK spawns a
 * CLI). Point the child at it with the returned `env`; every request it receives is served by the session.
 *
 * Upstream routing, first match wins:
 * 1. `x-viewport-upstream: <base URL>` request header.
 * 2. A `/__upstream/<host[:port]>/...` path prefix (scheme from `upstreamScheme`, default https).
 * 3. `upstream` (default `https://api.anthropic.com`).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { outsideReplay } from "./context.js";
import { ReplayMissError } from "./errors.js";
import { toWireResponse } from "./intercept.js";
import type { ReplaySession } from "./session.js";
import type { WireRequest, WireResponse } from "./types.js";

export interface ReplayProxyOptions {
  /** Base URL for requests without an explicit route. Default `https://api.anthropic.com`. */
  upstream?: string;
  /** Scheme for `/__upstream/<host>/` routes. Default `https`. */
  upstreamScheme?: "https" | "http";
  /** Do not keep the process alive for this proxy (the in-process `node:http` proxy sets it). Default false. */
  unref?: boolean;
}

export interface ReplayProxy {
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** Environment for the child process: `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` point at the proxy. */
  env: { ANTHROPIC_BASE_URL: string; OPENAI_BASE_URL: string };
  close(): Promise<void>;
}

export const UPSTREAM_HEADER = "x-viewport-upstream";
const ROUTE_PREFIX = "/__upstream/";
const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  UPSTREAM_HEADER,
]);

/** Resolve the real upstream URL for a proxied request path. Exported for tests. */
export function resolveUpstream(
  rawPath: string,
  headerBase: string | undefined,
  options: Required<Omit<ReplayProxyOptions, "unref">>,
): URL {
  if (headerBase !== undefined && headerBase !== "") return joinBase(headerBase, rawPath);
  if (rawPath.startsWith(ROUTE_PREFIX)) {
    const rest = rawPath.slice(ROUTE_PREFIX.length);
    const slash = rest.search(/[/?]/);
    const host = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? "/" : rest.slice(slash);
    return new URL(`${options.upstreamScheme}://${host}${tail.startsWith("?") ? `/${tail}` : tail}`);
  }
  return joinBase(options.upstream, rawPath);
}

function joinBase(base: string, rawPath: string): URL {
  const b = new URL(base);
  const prefix = b.pathname.replace(/\/+$/, "");
  return new URL(`${b.protocol}//${b.host}${prefix}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}`);
}

async function readBody(req: IncomingMessage): Promise<Uint8Array | null> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(chunk as Buffer);
  return parts.length === 0 ? null : Buffer.concat(parts);
}

/** Start a proxy on 127.0.0.1 with an ephemeral port, served by `session`. */
export async function startReplayProxy(session: ReplaySession, options: ReplayProxyOptions = {}): Promise<ReplayProxy> {
  const resolved: Required<Omit<ReplayProxyOptions, "unref">> = {
    upstream: options.upstream ?? "https://api.anthropic.com",
    upstreamScheme: options.upstreamScheme ?? "https",
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const header = req.headers[UPSTREAM_HEADER];
    const url = resolveUpstream(req.url ?? "/", Array.isArray(header) ? header[0] : header, resolved);
    const method = req.method ?? "GET";
    const body = await readBody(req);
    const forward = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      for (const v of Array.isArray(value) ? value : [value]) forward.append(name, v);
    }
    const upstream = (r: WireRequest): Promise<WireResponse> =>
      outsideReplay(async () =>
        toWireResponse(await fetch(r.url, { method: r.method, headers: forward, body: r.body })),
      );
    try {
      const served = await session.handle({ method, url, body }, upstream);
      res.writeHead(served.status, served.headers);
      for (const chunk of served.chunks) {
        res.write(chunk);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      res.end();
    } catch (error) {
      const miss = error instanceof ReplayMissError;
      const message = error instanceof Error ? error.message : String(error);
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : undefined);
        return;
      }
      res.writeHead(miss ? 400 : 502, {
        "content-type": "application/json",
        "x-should-retry": "false",
        "x-viewport-error": miss ? error.code : "evals.replay_proxy_upstream",
      });
      res.end(JSON.stringify({ type: "error", error: { type: miss ? "recording_miss" : "upstream_error", message } }));
    }
  };

  const server = createServer((req, res) => {
    void handle(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  if (options.unref) server.unref();
  const { port } = server.address() as AddressInfo;
  session.allowOwnPort(port);
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    env: {
      ANTHROPIC_BASE_URL: `${url}/__upstream/api.anthropic.com`,
      OPENAI_BASE_URL: `${url}/__upstream/api.openai.com/v1`,
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}
