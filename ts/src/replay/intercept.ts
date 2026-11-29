/**
 * Node interception, scoped by AsyncLocalStorage so concurrent tests replay independently.
 *
 * Four layers, installed together and idempotently:
 * 1. A `globalThis.fetch` wrapper. Callers of the global fetch (the openai and @anthropic-ai/sdk clients, the AI
 *    SDK, most frameworks) get native `Response` objects and a raw `ReplayMissError` on a miss.
 * 2. An undici global dispatcher interceptor. It catches everything that reaches the network through undici without
 *    going through the wrapper: a `fetch` reference captured before install, `undici.fetch`, `undici.request`.
 *    Node's built-in fetch reads the same global dispatcher, so this layer covers it too.
 * 3. `node:http` and `node:https` `request`/`get` (what @aws-sdk and other non-fetch clients use). A provider request
 *    is routed through a loopback replay proxy owned by the session, so it records and replays like fetch traffic.
 * 4. `net.Socket.prototype.connect`, the floor under every TCP and TLS client. In strict replay it refuses anything
 *    the layers above did not serve or allow.
 *
 * In strict replay (`replay` mode) a connection that has no recording and is not in `replay.allow_hosts` is refused
 * with `ReplayBlockedError` and counted on the session, at whichever layer sees it first. Upstream calls made on a
 * session's behalf run outside the scope (`outsideReplay`), so the layers never double-handle.
 *
 * While any strict scope is open, a context with no session (a timer armed before the scope, a callback of an
 * unrelated library) is held to the union of the open strict sessions' `allowHosts` at every layer. Child processes
 * started then get a blackhole `HTTP_PROXY`, and worker threads get the socket guard (see `patchChildProcess` and
 * `patchWorker` for exactly what that covers).
 */

import type * as ChildProcess from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type * as Http from "node:http";
import { STATUS_CODES } from "node:http";
import type * as Https from "node:https";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import * as tls from "node:tls";
import { pathToFileURL, urlToHttpOptions } from "node:url";
import type * as WorkerThreads from "node:worker_threads";
import { BroadcastChannel } from "node:worker_threads";
import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { holdIfSimulated } from "../clock/index.js";
import { activeStrictSessions, als, enterScope, governingSessions, leaveScope, outsideReplay } from "./context.js";
import { blackholeEnv, defaultPort } from "./normalize.js";
import type { ReplayProxy } from "./proxy.js";
import { decideEgress, type ReplaySession, refuse } from "./session.js";
import type { ServedResponse, WireRequest, WireResponse } from "./types.js";

export { currentSession, outsideReplay } from "./context.js";

// The CommonJS export objects are the mutable ones every importer shares (ESM namespaces are frozen copies, which
// `syncBuiltinESMExports` refreshes after a patch).
const nodeRequire = createRequire(import.meta.url);
const http = nodeRequire("node:http") as typeof Http;
const https = nodeRequire("node:https") as typeof Https;
const childProcess = nodeRequire("node:child_process") as typeof ChildProcess;
const workerThreads = nodeRequire("node:worker_threads") as typeof WorkerThreads;

type RequestFn = typeof http.request;

interface Installation {
  fetch: typeof globalThis.fetch;
  replayFetch: typeof globalThis.fetch;
  dispatcher: Dispatcher;
  http: { request: RequestFn; get: typeof http.get };
  https: { request: RequestFn; get: typeof https.get };
  connect: typeof net.Socket.prototype.connect;
  childProcess: Partial<typeof ChildProcess>;
  Worker: typeof WorkerThreads.Worker;
  channel: BroadcastChannel;
}
let installed: Installation | undefined;

/**
 * Install every interception layer. Idempotent. With no active session they are inert, so installing once per
 * process is safe. `withReplay` calls this for you.
 */
export function installReplay(): void {
  if (installed !== undefined) return;
  const originalFetch = globalThis.fetch;
  const previousDispatcher = getGlobalDispatcher();
  const replayFetch = makeReplayFetch(originalFetch);
  installed = {
    fetch: originalFetch,
    replayFetch,
    dispatcher: previousDispatcher,
    http: { request: http.request, get: http.get },
    https: { request: https.request, get: https.get },
    connect: net.Socket.prototype.connect,
    childProcess: Object.fromEntries(CHILD_FNS.map((k) => [k, childProcess[k]])) as Partial<typeof ChildProcess>,
    Worker: workerThreads.Worker,
    channel: workerChannel(),
  };
  setGlobalDispatcher(new ReplayDispatcher(previousDispatcher));
  globalThis.fetch = replayFetch;
  patchHttp(http, "http:", installed.http.request);
  patchHttp(https, "https:", installed.https.request);
  net.Socket.prototype.connect = guardedConnect(installed.connect);
  patchChildProcess(installed.childProcess);
  workerThreads.Worker = guardedWorker(installed.Worker);
  syncBuiltinESMExports();
}

/** Restore every patched layer. Leaves a fetch someone else installed alone. */
export function uninstallReplay(): void {
  if (installed === undefined) return;
  if (globalThis.fetch === installed.replayFetch) globalThis.fetch = installed.fetch;
  setGlobalDispatcher(installed.dispatcher);
  Object.assign(http, installed.http);
  Object.assign(https, installed.https);
  net.Socket.prototype.connect = installed.connect;
  Object.assign(childProcess, installed.childProcess);
  workerThreads.Worker = installed.Worker;
  installed.channel.close();
  syncBuiltinESMExports();
  installed = undefined;
}

/** Run `fn` with every provider request inside it (and its async descendants) served by `session`. */
export async function withReplay<T>(session: ReplaySession, fn: () => T | Promise<T>): Promise<T> {
  installReplay();
  enterScope(session);
  try {
    return await als.run(session, fn);
  } finally {
    ingestChildReports(session);
    leaveScope(session);
    if (session.closed) {
      // Late traffic from timers armed inside the scope is refused from now on, so its proxy can go.
      const proxy = proxies.get(session);
      proxies.delete(session);
      if (proxy !== undefined) await proxy.then((p) => p.close()).catch(() => {});
    }
  }
}

/** The URL a fetch input names, without reading its body. */
const urlOf = (input: string | URL | Request): URL | undefined => {
  try {
    return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  } catch {
    return undefined;
  }
};

/** Where a connection goes: a URL's host and port, with IPv6 brackets removed. */
const portOf = (url: URL): number => (url.port === "" ? defaultPort(url.protocol) : Number(url.port));

// ---------------------------------------------------------------------------------------------------------------
// Layer 1: globalThis.fetch

function makeReplayFetch(original: typeof globalThis.fetch): typeof globalThis.fetch {
  return async function replayFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const session = als.getStore();
    if (session === undefined) {
      const governing = governingSessions();
      const target = governing.length ? urlOf(input) : undefined;
      if (target && decideEgress(governing, target.hostname, portOf(target), false) === "block") {
        throw refuse(governing, target.hostname, portOf(target), "fetch");
      }
      return original(input, init);
    }
    const request = new Request(input, init);
    const url = new URL(request.url);
    const egress = session.egress(url.hostname, portOf(url));
    if (egress === "allow") return original(input, init);
    if (egress === "block") throw session.block(url.hostname, portOf(url), "fetch");
    request.signal.throwIfAborted();

    const body = request.body === null ? null : new Uint8Array(await request.arrayBuffer());
    const wire: WireRequest = { method: request.method, url, body };
    const upstreamRaw = (r: WireRequest): Promise<WireResponse> =>
      outsideReplay(async () => {
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        const res = await original(r.url, {
          method: r.method,
          headers,
          body: r.body,
          signal: request.signal,
          redirect: request.redirect,
        });
        return toWireResponse(res);
      });
    const served = await session.handle(wire, (r) => holdIfSimulated(upstreamRaw(r)));
    return toFetchResponse(served, url, request.signal);
  };
}

/** Buffer a fetch `Response` (already decompressed by fetch) into a `WireResponse`. */
export async function toWireResponse(res: Response): Promise<WireResponse> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

/** A native `Response` that streams the served chunks one per read. */
export function toFetchResponse(served: ServedResponse, url: URL, signal?: AbortSignal): Response {
  const chunks = [...served.chunks];
  const body = NULL_BODY_STATUS.has(served.status)
    ? null
    : new ReadableStream<Uint8Array>({
        pull(controller) {
          if (signal?.aborted) {
            controller.error(signal.reason);
            return;
          }
          const next = chunks.shift();
          if (next === undefined) controller.close();
          else controller.enqueue(next);
        },
      });
  const response = new Response(body, {
    status: served.status,
    statusText: STATUS_CODES[served.status] ?? "",
    headers: served.headers,
  });
  Object.defineProperty(response, "url", { value: url.href });
  return response;
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 2: undici global dispatcher

type Handler = Dispatcher.DispatchHandler;
type Controller = Dispatcher.DispatchController;

/**
 * Wraps the previous global dispatcher. Non-provider traffic, and all traffic outside a scope, is forwarded
 * untouched. Accepts both handler APIs: undici 7's (`onResponseStart`...) and the legacy one (`onHeaders`...),
 * which Node 22's bundled fetch still uses.
 */
class ReplayDispatcher extends Dispatcher {
  constructor(readonly inner: Dispatcher) {
    super();
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Handler): boolean {
    const session = als.getStore();
    const governing = governingSessions();
    if ((session === undefined && governing.length === 0) || opts.origin === undefined || opts.origin === null) {
      return this.inner.dispatch(opts, handler);
    }
    let url: URL;
    try {
      url = new URL(opts.path, opts.origin);
    } catch {
      return this.inner.dispatch(opts, handler);
    }
    // A session-less context checks here too: a pooled keep-alive socket would never reach the connect guard.
    const egress = decideEgress(session ? [session] : governing, url.hostname, portOf(url), session !== undefined);
    if (egress === "allow") return this.inner.dispatch(opts, handler);
    if (egress === "block" || session === undefined) {
      const respond = responder(handler, makeController());
      const error = refuse(session ? [session] : governing, url.hostname, portOf(url), "undici");
      queueMicrotask(() => {
        respond.start();
        respond.error(error);
      });
      return true;
    }
    void serveThroughDispatcher(session, this.inner, opts, handler, url);
    return true;
  }

  override close(): Promise<void>;
  override close(callback: () => void): void;
  override close(callback?: () => void): Promise<void> | void {
    // The wrapped dispatcher is shared process-wide; closing the wrapper must not close it.
    if (callback !== undefined) queueMicrotask(callback);
    else return Promise.resolve();
  }

  override destroy(): Promise<void>;
  override destroy(err: Error | null): Promise<void>;
  override destroy(callback: () => void): void;
  override destroy(err: Error | null, callback: () => void): void;
  override destroy(a?: Error | null | (() => void), b?: () => void): Promise<void> | void {
    const callback = typeof a === "function" ? a : b;
    if (callback !== undefined) queueMicrotask(callback);
    else return Promise.resolve();
  }
}

/**
 * The controller a served response hands its handler. `rawHeaders` matters: undici 8 (bundled with Node 26) builds
 * fetch's response headers from `controller.rawHeaders` and ignores the headers object when that is an array, so a
 * controller without it serves a response with no headers at all (no content-type, so SDKs stop parsing JSON).
 */
type ServedController = Controller & { reasonOrAbort(): Error; rawHeaders: Buffer[]; rawTrailers: Buffer[] };

function makeController(): ServedController {
  let aborted = false;
  let reason: Error | null = null;
  return {
    rawHeaders: [],
    rawTrailers: [],
    get aborted() {
      return aborted;
    },
    get paused() {
      return false;
    },
    get reason() {
      return reason;
    },
    abort(r: Error) {
      aborted = true;
      reason = r;
    },
    pause() {},
    resume() {},
    reasonOrAbort() {
      return reason ?? new DOMException("This operation was aborted", "AbortError");
    },
  };
}

/** Feed a served response to a handler of either API generation. */
function responder(handler: Handler, controller: ServedController) {
  const modern = typeof handler.onRequestStart === "function" || typeof handler.onResponseStart === "function";
  return {
    start(): void {
      if (modern) handler.onRequestStart?.(controller, {});
      else handler.onConnect?.((err) => controller.abort(err ?? new Error("aborted")));
    },
    headers(status: number, headers: Record<string, string>): void {
      const text = STATUS_CODES[status] ?? "";
      const raw = Object.entries(headers).flatMap(([k, v]) => [Buffer.from(k, "latin1"), Buffer.from(v, "latin1")]);
      controller.rawHeaders = raw;
      if (modern) handler.onResponseStart?.(controller, status, headers, text);
      else handler.onHeaders?.(status, raw, () => {}, text);
    },
    data(chunk: Uint8Array): void {
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (modern) handler.onResponseData?.(controller, buf);
      else handler.onData?.(buf);
    },
    end(): void {
      if (modern) handler.onResponseEnd?.(controller, {});
      else handler.onComplete?.([]);
    },
    error(err: Error): void {
      if (modern) handler.onResponseError?.(controller, err);
      else if (handler.onError) handler.onError(err);
    },
  };
}

async function serveThroughDispatcher(
  session: ReplaySession,
  inner: Dispatcher,
  opts: Dispatcher.DispatchOptions,
  handler: Handler,
  url: URL,
): Promise<void> {
  const controller = makeController();
  const respond = responder(handler, controller);
  try {
    respond.start();
    const body = await bufferBody(opts.body);
    const upstreamRaw = (r: WireRequest): Promise<WireResponse> =>
      outsideReplay(() =>
        collect(inner, {
          ...opts,
          body: r.body === null ? null : Buffer.from(r.body),
          headers: upstreamHeaders(opts.headers),
        }),
      );
    const served = await session.handle({ method: opts.method, url, body }, (r) => holdIfSimulated(upstreamRaw(r)));
    if (controller.aborted) throw controller.reasonOrAbort();
    respond.headers(served.status, served.headers);
    for (const chunk of served.chunks) {
      // Yield between events so streaming consumers see them arrive one by one.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (controller.aborted) throw controller.reasonOrAbort();
      respond.data(chunk);
    }
    respond.end();
  } catch (error) {
    respond.error(error instanceof Error ? error : new Error(String(error)));
  }
}

/** Request headers for the real upstream call: no stale length, and no compression (we store decoded text). */
export function upstreamHeaders(headers: Dispatcher.DispatchOptions["headers"]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const put = (name: string, value: unknown): void => {
    const lower = name.toLowerCase();
    if (value === undefined || value === null || lower === "content-length" || lower === "accept-encoding") return;
    const values = Array.isArray(value) ? value.map(String) : [String(value)];
    const existing = out[lower];
    out[lower] =
      existing === undefined ? (values.length === 1 ? (values[0] as string) : values) : [existing, values].flat();
  };
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) put(String(headers[i]), headers[i + 1]);
  } else if (headers !== null && headers !== undefined) {
    const entries =
      Symbol.iterator in headers
        ? [...(headers as Iterable<readonly [string, unknown]>)]
        : Object.entries(headers as Record<string, unknown>);
    for (const [name, value] of entries) put(name, value);
  }
  out["accept-encoding"] = "identity";
  return out;
}

const textEncoder = new TextEncoder();

/** Buffer any undici request body shape: string, bytes, Node stream, async or sync iterable. */
export async function bufferBody(body: Dispatcher.DispatchOptions["body"]): Promise<Uint8Array | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return textEncoder.encode(body);
  if (body instanceof Uint8Array) return body;
  const toBytes = (part: unknown): Uint8Array =>
    typeof part === "string" ? textEncoder.encode(part) : (part as Uint8Array);
  if (typeof (body as Partial<AsyncIterable<unknown>>)[Symbol.asyncIterator] === "function") {
    const parts: Uint8Array[] = [];
    for await (const part of body as AsyncIterable<unknown>) parts.push(toBytes(part));
    return Buffer.concat(parts);
  }
  if (typeof (body as Partial<Iterable<unknown>>)[Symbol.iterator] === "function") {
    return Buffer.concat([...(body as Iterable<unknown>)].map(toBytes));
  }
  throw new TypeError("replay: unsupported undici request body type");
}

/** Dispatch for real and buffer the whole response. Uses the legacy handler API, which undici 6 and 7 both accept. */
function collect(dispatcher: Dispatcher, opts: Dispatcher.DispatchOptions): Promise<WireResponse> {
  return new Promise((resolve, reject) => {
    let status = 0;
    const headers: Record<string, string> = {};
    const parts: Buffer[] = [];
    const handler: Handler = {
      onConnect() {},
      onHeaders(statusCode, raw) {
        if (statusCode < 200) return true; // 1xx informational: wait for the final head
        status = statusCode;
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const name = String(raw[i]).toLowerCase();
          const value = String(raw[i + 1]);
          headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
        }
        return true;
      },
      onData(chunk) {
        parts.push(chunk);
        return true;
      },
      onComplete() {
        resolve({ status, headers, body: Buffer.concat(parts) });
      },
      onError(error) {
        reject(error);
      },
    };
    try {
      dispatcher.dispatch(opts, handler);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 3: node:http and node:https

const proxies = new WeakMap<ReplaySession, Promise<ReplayProxy>>();
/** Each session's proxy token, known before its proxy starts, so a request can carry it at creation. */
const proxyTokens = new WeakMap<ReplaySession, string>();

function proxyToken(session: ReplaySession): string {
  let token = proxyTokens.get(session);
  if (token === undefined) {
    token = randomBytes(32).toString("hex");
    proxyTokens.set(session, token);
  }
  return token;
}

/**
 * The session's loopback replay proxy, started on first use (outside the scope), unreferenced so it never keeps the
 * process alive, and closed when the session's last scope ends. A closed session never gets a new one: its late
 * requests are blocked before they get here.
 */
function proxyFor(session: ReplaySession): Promise<ReplayProxy> {
  if (session.closed) return Promise.reject(new Error("replay: the scope already ended; no proxy for late requests"));
  let proxy = proxies.get(session);
  if (proxy === undefined) {
    proxy = outsideReplay(async () => {
      const { startReplayProxy } = await import("./proxy.js");
      return startReplayProxy(session, { unref: true, token: proxyToken(session) });
    });
    proxies.set(session, proxy);
  }
  return proxy;
}

/** Merge `request(url?, options?, callback?)` into one options object and the callback. */
function httpOptions(args: unknown[]): { options: Http.RequestOptions; callback: unknown } {
  let [first, second, third] = args;
  let options: Http.RequestOptions = {};
  if (typeof first === "string" || first instanceof URL) {
    options = urlToHttpOptions(typeof first === "string" ? new URL(first) : first) as Http.RequestOptions;
    first = undefined;
  }
  if (first !== undefined && typeof first === "object" && first !== null) {
    options = { ...options, ...(first as Http.RequestOptions) };
  } else if (typeof second === "object" && second !== null) {
    options = { ...options, ...(second as Http.RequestOptions) };
    second = third;
  }
  const callback = typeof first === "function" ? first : typeof second === "function" ? second : third;
  return { options, callback };
}

/** A socket that fails with `error` as soon as the request attaches to it. */
function failingSocket(error: Error): net.Socket {
  const socket = new net.Socket();
  process.nextTick(() => socket.destroy(error));
  return socket;
}

function setHeader(
  headers: Http.RequestOptions["headers"],
  name: string,
  value: string,
): Http.RequestOptions["headers"] {
  if (Array.isArray(headers)) return [...headers, name, value];
  return { ...(headers ?? {}), [name]: value };
}

function patchHttp(mod: typeof http | typeof https, protocol: "http:" | "https:", original: RequestFn): void {
  const transport = protocol === "https:" ? "node:https" : "node:http";
  const request = function request(this: unknown, ...args: unknown[]): Http.ClientRequest {
    const session = als.getStore();
    const governing = governingSessions();
    const call = (...a: unknown[]) => (original as (...x: unknown[]) => Http.ClientRequest).apply(mod, a);
    if (session === undefined && governing.length === 0) return call(...args);
    let parsed: ReturnType<typeof httpOptions>;
    try {
      parsed = httpOptions(args);
    } catch {
      return call(...args);
    }
    const { options, callback } = parsed;
    if (options.socketPath !== undefined) return call(...args);
    const host = String(options.hostname ?? options.host ?? "localhost").replace(/^\[|\]$/g, "");
    const port = Number(options.port ?? options.defaultPort ?? defaultPort(String(options.protocol ?? protocol)));
    // A session-less context checks here too: an agent's keep-alive socket would never reach the connect guard.
    const egress = decideEgress(session ? [session] : governing, host, port, session !== undefined);
    if (egress === "allow") return call(...args);
    const rest: Http.RequestOptions = { ...options, agent: undefined };
    if (egress === "block" || session === undefined) {
      const error = refuse(session ? [session] : governing, host, port, transport);
      return call({ ...rest, createConnection: () => failingSocket(error) }, callback);
    }
    // A provider request: send it as plain HTTP to the session's proxy, which serves or records it.
    const scheme = String(options.protocol ?? protocol);
    const origin = `${scheme}//${host.includes(":") ? `[${host}]` : host}${port === defaultPort(scheme) ? "" : `:${port}`}`;
    const createConnection = (_o: unknown, done: (err: Error | null, socket?: net.Socket) => void): undefined => {
      proxyFor(session).then(
        (p) => done(null, net.connect(Number(new URL(p.url).port), "127.0.0.1")),
        (err: unknown) => done(err instanceof Error ? err : new Error(String(err))),
      );
      return undefined;
    };
    return call(
      {
        ...rest,
        headers: setHeader(
          setHeader(options.headers, "x-viewport-upstream", origin),
          "x-viewport-proxy-token",
          proxyToken(session),
        ),
        createConnection,
      },
      callback,
    );
  } as RequestFn;
  const get = function get(this: unknown, ...args: unknown[]): Http.ClientRequest {
    const req = (request as (...x: unknown[]) => Http.ClientRequest)(...args);
    req.end();
    return req;
  } as typeof http.get;
  Object.assign(mod, { request, get });
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 4: net.Socket.prototype.connect

/** The host and port of a `connect` call, or `undefined` for an IPC path. */
function connectTarget(args: unknown[]): { host: string; port: number } | undefined {
  let first = args[0];
  if (Array.isArray(first)) first = first[0]; // net.connect passes its normalized [options, callback]
  if (typeof first === "object" && first !== null) {
    const o = first as { path?: unknown; host?: unknown; port?: unknown };
    if (o.path !== undefined) return undefined;
    return { host: typeof o.host === "string" && o.host !== "" ? o.host : "localhost", port: Number(o.port) };
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return { host: typeof args[1] === "string" ? args[1] : "localhost", port: Number(first) };
  }
  return undefined;
}

function guardedConnect(original: typeof net.Socket.prototype.connect): typeof net.Socket.prototype.connect {
  return function connect(this: net.Socket, ...args: unknown[]): net.Socket {
    const governing = governingSessions();
    const target = governing.length ? connectTarget(args) : undefined;
    if (target !== undefined) {
      const session = als.getStore();
      // At this layer even a provider host is refused: nothing above served it, so replay cannot.
      const allowed = session
        ? session.egress(target.host, target.port) === "allow"
        : decideEgress(governing, target.host, target.port, false) === "allow";
      if (!allowed) {
        const error = refuse(governing, target.host, target.port, this instanceof tls.TLSSocket ? "tls" : "net");
        process.nextTick(() => this.destroy(error));
        return this;
      }
    }
    return (original as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
}

// ---------------------------------------------------------------------------------------------------------------
// Child processes and worker threads: outside every layer above

const CHILD_FNS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const;

/** The allow lists of the sessions governing the current context, merged. */
const governingAllowHosts = (sessions: readonly ReplaySession[]): string[] => [
  ...new Set([
    ...sessions.flatMap((s) => s.allowHosts),
    // A child must reach the scope's replay proxy (the Claude Agent SDK adapter points its CLI there).
    ...(sessions.some((s) => s.hasOwnProxy) ? ["127.0.0.1"] : []),
  ]),
];

/** `args` with `options.env` extended by `extra(baseEnv)`: the options object is found or inserted. */
function withChildEnv(args: unknown[], extra: (base: NodeJS.ProcessEnv) => Record<string, string>): unknown[] {
  const out = [...args];
  let i = out.findIndex((x, k) => k > 0 && typeof x === "object" && x !== null && !Array.isArray(x));
  if (i === -1) {
    i = Array.isArray(out[1]) ? 2 : 1;
    out.splice(i, 0, {});
  }
  const options = out[i] as { env?: NodeJS.ProcessEnv };
  const base = options.env ?? process.env;
  out[i] = { ...options, env: { ...base, ...extra(base) } };
  return out;
}

let guardFile: string | undefined;
/** Where refusals in child processes are reported, per spawn, and the sessions they count on. */
const childReports: Array<{ path: string; sessions: ReplaySession[] }> = [];

/** The child guard on disk, written once per process and removed when it exits. */
function childGuardFile(): string {
  if (guardFile === undefined) {
    const file = join(tmpdir(), `viewport-evals-guard-${process.pid}-${randomUUID()}.mjs`);
    writeFileSync(file, CHILD_GUARD);
    process.once("exit", () => {
      rmSync(file, { force: true });
      for (const r of childReports) rmSync(r.path, { force: true });
    });
    guardFile = file;
  }
  return guardFile;
}

/**
 * Count what child processes of `session` refused, from their report files. Best effort: a child still running when
 * the scope ends reports too late to count, though its connections are still refused.
 */
function ingestChildReports(session: ReplaySession): void {
  for (let i = childReports.length - 1; i >= 0; i--) {
    const entry = childReports[i] as { path: string; sessions: ReplaySession[] };
    if (!entry.sessions.includes(session)) continue;
    childReports.splice(i, 1);
    let text = "";
    try {
      text = readFileSync(entry.path, "utf8");
    } catch {
      continue; // no refusals
    }
    rmSync(entry.path, { force: true });
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const { host, port } = JSON.parse(line) as { host: string; port: number };
        refuse(entry.sessions, String(host), Number(port), "child process");
      } catch {
        // a torn line from a killed child: skip it
      }
    }
  }
}

/**
 * While strict replay governs the caller, every child process (spawn, exec, execFile, fork and their sync forms)
 * starts with `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` (both cases) pointing at a closed loopback port and
 * `NO_PROXY` set from `allowHosts`, which stops clients that honor proxy variables (curl, most HTTP libraries). A Node
 * child also preloads the socket guard through `NODE_OPTIONS` (kept after any options already there), so its fetch
 * and sockets are refused like a worker's and counted when the scope ends. A non-Node child that ignores proxy
 * variables, or a Node child started with `NODE_OPTIONS` stripped, is not covered.
 */
function patchChildProcess(originals: Partial<typeof ChildProcess>): void {
  const patched: Record<string, unknown> = {};
  for (const name of CHILD_FNS) {
    const original = originals[name] as ((...a: unknown[]) => unknown) | undefined;
    if (original === undefined) continue;
    patched[name] = function guardedChild(this: unknown, ...args: unknown[]): unknown {
      const governing = governingSessions();
      if (governing.length === 0) return original.apply(this, args);
      const allow = governingAllowHosts(governing);
      const report = join(tmpdir(), `viewport-evals-blocked-${process.pid}-${randomUUID()}.jsonl`);
      childReports.push({ path: report, sessions: governing });
      const preload = `--import=${pathToFileURL(childGuardFile()).href}`;
      return original.apply(
        this,
        withChildEnv(args, (base) => ({
          ...blackholeEnv(allow),
          NODE_OPTIONS: [base.NODE_OPTIONS, preload].filter((x) => x !== undefined && x !== "").join(" "),
          VIEWPORT_EVALS_REPLAY_ALLOW: JSON.stringify(allow),
          VIEWPORT_EVALS_REPLAY_REPORT: report,
        })),
      );
    };
  }
  Object.assign(childProcess, patched);
}

const BLOCKED_CHANNEL = "viewport-evals:replay-blocked";

/** Counts connections a worker's guard refused on the strict sessions open in this thread. */
function workerChannel(): BroadcastChannel {
  const channel = new BroadcastChannel(BLOCKED_CHANNEL);
  channel.onmessage = (event: unknown) => {
    const { host, port } = (event as { data: { host: string; port: number } }).data;
    const sessions = activeStrictSessions();
    if (sessions.length) refuse(sessions, host, port, "worker");
  };
  (channel as unknown as { unref?: () => void }).unref?.();
  return channel;
}

/**
 * The socket guard as one expression: an IIFE whose parameters are its only names, so it can sit in front of a
 * user's eval worker code without colliding with anything the user declares. `report(host, port)` tells the parent.
 * The matching rules are those of `hostPortMatcher` with the localhost alias.
 */
const GUARD = String.raw`((net, allowList, report, label) => {
  const rules = allowList.map((p) => {
    const lower = p.toLowerCase();
    const b = lower.startsWith("[") ? lower.indexOf("]") : -1;
    const host = b > 0 ? lower.slice(1, b) : lower.split(":")[0];
    const port = b > 0 ? lower.slice(b + 1).replace(/^:/, "") : lower.split(":")[1];
    const source = host.split("*").map((x) => x.replace(/[.+?^(){}$|[\]\\]/g, "\\$&")).join("[^.:]+");
    return { re: new RegExp("^" + source + "$"), port: port === undefined || port === "" || port === "*" ? undefined : Number(port), lb: host === "localhost" };
  });
  const loopback = (h) => h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  const allowed = (raw, port) => {
    const h = String(raw).toLowerCase().replace(/^\[|\]$/g, "");
    return rules.some((a) => (a.port === undefined || a.port === port) && (a.re.test(h) || (a.lb && loopback(h))));
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    let o = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof o === "number" || (typeof o === "string" && /^\d+$/.test(o))) o = { port: o, host: args[1] };
    if (o && typeof o === "object" && o.path === undefined) {
      const host = typeof o.host === "string" && o.host !== "" ? o.host : "localhost";
      const port = Number(o.port);
      if (!allowed(host, port)) {
        report(host, port);
        const error = new Error("replay blocked a live connection to " + host + ":" + port + " (" + label + "). Replay only serves recorded responses. Make model calls in the test process; add your own services to replay.allow_hosts or fake them.");
        error.code = "evals.replay_blocked";
        process.nextTick(() => this.destroy(error));
        return this;
      }
    }
    return connect.apply(this, args);
  };
})`;

/** The guard a worker runs first: allow list inlined, refusals reported over a BroadcastChannel. */
function workerGuardSource(allow: readonly string[]): string {
  const channel = JSON.stringify(BLOCKED_CHANNEL);
  return `${GUARD}(require("node:net"), ${JSON.stringify(allow)}, (() => { const c = new BroadcastChannel(${channel}); c.unref?.(); return (host, port) => c.postMessage({ host, port }); })(), "worker");`;
}

/** The guard a Node child preloads (`NODE_OPTIONS=--import`): allow list and report file from its environment. */
const CHILD_GUARD = `import net from "node:net";
import { appendFileSync } from "node:fs";
${GUARD}(net, JSON.parse(process.env.${"VIEWPORT_EVALS_REPLAY_ALLOW"} || "[]"), (host, port) => {
  const file = process.env.${"VIEWPORT_EVALS_REPLAY_REPORT"};
  if (file) try { appendFileSync(file, JSON.stringify({ host, port }) + "\\n"); } catch {}
}, "child process");
`;

/**
 * Workers created while strict replay governs the caller start with a socket guard: an eval worker gets it in front
 * of its code, a file worker starts from a two-line bootstrap that installs it and then imports the file. The guard
 * refuses every connection not in \`allowHosts\` and reports it to the parent, so the case errors with
 * \`evals.replay_blocked\`. Recorded responses are never served inside a worker. Not covered: workers created before
 * the scope opened, a \`Worker\` reference captured through CommonJS before \`installReplay\`, and a worker that
 * replaces \`net.Socket.prototype.connect\` itself.
 */
function guardedWorker(Original: typeof WorkerThreads.Worker): typeof WorkerThreads.Worker {
  return class GuardedWorker extends Original {
    constructor(filename: string | URL, options: WorkerThreads.WorkerOptions = {}) {
      const governing = governingSessions();
      if (governing.length === 0) {
        super(filename, options);
        return;
      }
      const guard = workerGuardSource(governingAllowHosts(governing));
      const entry =
        options.eval === true
          ? String(filename)
          : `import(${JSON.stringify(filename instanceof URL ? filename.href : pathToFileURL(resolvePath(String(filename))).href)});`;
      super(`${guard}\n${entry}`, { ...options, eval: true });
    }
  } as typeof WorkerThreads.Worker;
}
