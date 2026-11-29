/**
 * A local replay proxy for agent stacks that call providers from a child process (the Claude Agent SDK spawns a
 * CLI). Point the child at it with the returned `env`; every request it receives is served by the session.
 *
 * It is not an open relay. Every request must name the proxy by a loopback Host (`127.0.0.1:<port>` or
 * `localhost:<port>`, so a DNS-rebinding page is refused) and start with the proxy's random path token (part of
 * `url` and `env`, so another local process cannot use it). An upstream must be a provider host the session records
 * (the default list, `replay.hosts`, `upstream`) or an allow-listed host (`replay.allowHosts`, forwarded live and
 * never stored); anything else is refused with 403.
 *
 * Upstream routing, after the token, first match wins:
 * 1. `x-viewport-upstream: <base URL>` request header.
 * 2. A `/__upstream/<host[:port]>/...` path prefix (scheme from `upstreamScheme`, default https).
 * 3. `upstream` (default `https://api.anthropic.com`).
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { outsideReplay } from "./context.js";
import { ReplayMissError } from "./errors.js";
import { toWireResponse } from "./intercept.js";
import { defaultPort } from "./normalize.js";
import type { ReplaySession } from "./session.js";
import { serveWire } from "./session.js";
import type { WireRequest, WireResponse } from "./types.js";

export interface ReplayProxyOptions {
  /**
   * Base URL for requests without an explicit route. Default `https://api.anthropic.com`. Its host is registered
   * with the session as a provider host (like a `wrap()`ed client's base URL), so it is recorded and replayed.
   */
  upstream?: string;
  /** Scheme for `/__upstream/<host>/` routes. Default `https`. */
  upstreamScheme?: "https" | "http";
  /** Do not keep the process alive for this proxy (the in-process `node:http` proxy sets it). Default false. */
  unref?: boolean;
  /**
   * The secret every request must carry. Default: 32 random bytes, hex. The in-process `node:http` layer passes its
   * own so it can vouch for requests (header `x-viewport-proxy-token`) before the proxy has started.
   */
  token?: string;
}

export interface ReplayProxy {
  /** `http://127.0.0.1:<port>/<token>`: the base URL to hand a child. Requests without the token are refused. */
  url: string;
  /** Environment for the child process: `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` point at the proxy. */
  env: { ANTHROPIC_BASE_URL: string; OPENAI_BASE_URL: string };
  close(): Promise<void>;
}

export const UPSTREAM_HEADER = "x-viewport-upstream";
/** The in-process `node:http` layer's credential: its requests keep the provider's own Host header. */
export const PROXY_TOKEN_HEADER = "x-viewport-proxy-token";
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
  PROXY_TOKEN_HEADER,
]);

/** Resolve the real upstream URL for a proxied request path. Exported for tests. */
export function resolveUpstream(
  rawPath: string,
  headerBase: string | undefined,
  options: { upstream: string; upstreamScheme: "https" | "http" },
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

const sameSecret = (given: string, token: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * The request path with the proxy's token removed, or `undefined` when the request is not authorized: a loopback
 * Host naming the proxy's port and the token as the first path segment, or (in-process only) the token header.
 * Exported for tests.
 */
export function authorize(
  rawPath: string,
  headers: { host?: string | undefined; token?: string | undefined },
  port: number,
  token: string,
): string | undefined {
  if (headers.token !== undefined && sameSecret(headers.token, token)) return rawPath;
  const host = (headers.host ?? "").toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return undefined;
  const match = /^\/([^/?]*)(.*)$/s.exec(rawPath);
  if (match === null || !sameSecret(match[1] ?? "", token)) return undefined;
  const rest = match[2] ?? "";
  return rest === "" || rest.startsWith("?") ? `/${rest}` : rest;
}

/** Start a proxy on 127.0.0.1 with an ephemeral port, served by `session`. */
export async function startReplayProxy(session: ReplaySession, options: ReplayProxyOptions = {}): Promise<ReplayProxy> {
  const resolved = {
    upstream: options.upstream ?? "https://api.anthropic.com",
    upstreamScheme: options.upstreamScheme ?? "https",
  } as const;
  const token = options.token ?? randomBytes(32).toString("hex");
  session.addHost(resolved.upstream);
  let port = 0;

  const refuse = (res: ServerResponse, status: number, code: string, message: string): void => {
    res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false", "x-viewport-error": code });
    res.end(JSON.stringify({ type: "error", error: { type: "forbidden", message } }));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
    const path = authorize(
      req.url ?? "/",
      { host: req.headers.host, token: one(req.headers[PROXY_TOKEN_HEADER]) },
      port,
      token,
    );
    if (path === undefined) {
      req.resume();
      return refuse(res, 403, "evals.replay_proxy_forbidden", "replay proxy: missing token or non-loopback Host");
    }
    let url: URL;
    try {
      url = resolveUpstream(path, one(req.headers[UPSTREAM_HEADER]), resolved);
    } catch {
      req.resume();
      return refuse(res, 400, "evals.replay_proxy_bad_upstream", "replay proxy: the upstream is not a valid URL");
    }
    const upstreamPort = url.port === "" ? defaultPort(url.protocol) : Number(url.port);
    const egress = session.proxyEgress(url.hostname, upstreamPort);
    if (egress === "block") {
      req.resume();
      return refuse(
        res,
        403,
        "evals.replay_proxy_forbidden_upstream",
        `replay proxy: ${url.host} is neither a provider host nor allow-listed; add it to replay.hosts or replay.allowHosts`,
      );
    }
    const method = req.method ?? "GET";
    const body = await readBody(req);
    const forward = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      for (const v of Array.isArray(value) ? value : [value]) forward.append(name, v);
    }
    // Redirects are returned, never followed: a provider or allowed host cannot bounce the proxy elsewhere.
    const upstream = (r: WireRequest): Promise<WireResponse> =>
      outsideReplay(async () =>
        toWireResponse(await fetch(r.url, { method: r.method, headers: forward, body: r.body, redirect: "manual" })),
      );
    try {
      // An allow-listed host is relayed live and never stored: only provider traffic belongs in a fixture.
      const served =
        egress === "serve"
          ? await session.handle({ method, url, body }, upstream)
          : serveWire(await upstream({ method, url, body }));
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
  port = (server.address() as AddressInfo).port;
  session.allowOwnPort(port);
  const url = `http://127.0.0.1:${port}/${token}`;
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
