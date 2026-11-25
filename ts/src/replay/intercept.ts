/**
 * Node interception, scoped by AsyncLocalStorage so concurrent tests replay independently.
 *
 * Two layers, installed together and idempotently:
 * 1. A `globalThis.fetch` wrapper. Callers of the global fetch (the openai and @anthropic-ai/sdk clients, the AI
 *    SDK, most frameworks) get native `Response` objects and a raw `ReplayMissError` on a miss.
 * 2. An undici global dispatcher interceptor. It catches everything that reaches the network through undici without
 *    going through the wrapper: a `fetch` reference captured before install, `undici.fetch`, `undici.request`.
 *    Node's built-in fetch reads the same global dispatcher, so this layer covers it too.
 *
 * Upstream calls made on a session's behalf run outside the scope (`als.exit`), so the layers never double-handle.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { STATUS_CODES } from "node:http";
import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { holdIfSimulated } from "../clock/index.js";
import type { ReplaySession } from "./session.js";
import type { ServedResponse, WireRequest, WireResponse } from "./types.js";

const als = new AsyncLocalStorage<ReplaySession>();

/** The session active in the current async context, if any. */
export const currentSession = (): ReplaySession | undefined => als.getStore();

/** Run `fn` with no active session: its traffic goes straight to the network. */
export const outsideReplay = <T>(fn: () => T): T => als.exit(fn);

interface Installation {
  fetch: typeof globalThis.fetch;
  replayFetch: typeof globalThis.fetch;
  dispatcher: Dispatcher;
}
let installed: Installation | undefined;

/**
 * Install both interception layers. Idempotent. With no active session they are inert, so installing once per
 * process is safe. `withReplay` calls this for you.
 */
export function installReplay(): void {
  if (installed !== undefined) return;
  const originalFetch = globalThis.fetch;
  const previousDispatcher = getGlobalDispatcher();
  const replayFetch = makeReplayFetch(originalFetch);
  setGlobalDispatcher(new ReplayDispatcher(previousDispatcher));
  globalThis.fetch = replayFetch;
  installed = { fetch: originalFetch, replayFetch, dispatcher: previousDispatcher };
}

/** Restore the original `globalThis.fetch` and global dispatcher. Leaves a fetch someone else installed alone. */
export function uninstallReplay(): void {
  if (installed === undefined) return;
  if (globalThis.fetch === installed.replayFetch) globalThis.fetch = installed.fetch;
  setGlobalDispatcher(installed.dispatcher);
  installed = undefined;
}

/** Run `fn` with every provider request inside it (and its async descendants) served by `session`. */
export async function withReplay<T>(session: ReplaySession, fn: () => T | Promise<T>): Promise<T> {
  installReplay();
  return als.run(session, fn);
}

// ---------------------------------------------------------------------------------------------------------------
// Layer 1: globalThis.fetch

function makeReplayFetch(original: typeof globalThis.fetch): typeof globalThis.fetch {
  return async function replayFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const session = als.getStore();
    if (session === undefined) return original(input, init);
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!session.matches(url)) return original(input, init);
    request.signal.throwIfAborted();

    const body = request.body === null ? null : new Uint8Array(await request.arrayBuffer());
    const wire: WireRequest = { method: request.method, url, body };
    const upstreamRaw = (r: WireRequest): Promise<WireResponse> =>
      als.exit(async () => {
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
    if (session === undefined || opts.origin === undefined || opts.origin === null) {
      return this.inner.dispatch(opts, handler);
    }
    let url: URL;
    try {
      url = new URL(opts.path, opts.origin);
    } catch {
      return this.inner.dispatch(opts, handler);
    }
    if (!session.matches(url)) return this.inner.dispatch(opts, handler);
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

function makeController(): Controller & { reasonOrAbort(): Error } {
  let aborted = false;
  let reason: Error | null = null;
  return {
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
function responder(handler: Handler, controller: Controller) {
  const modern = typeof handler.onRequestStart === "function" || typeof handler.onResponseStart === "function";
  return {
    start(): void {
      if (modern) handler.onRequestStart?.(controller, {});
      else handler.onConnect?.((err) => controller.abort(err ?? new Error("aborted")));
    },
    headers(status: number, headers: Record<string, string>): void {
      const text = STATUS_CODES[status] ?? "";
      if (modern) handler.onResponseStart?.(controller, status, headers, text);
      else {
        const raw = Object.entries(headers).flatMap(([k, v]) => [Buffer.from(k, "latin1"), Buffer.from(v, "latin1")]);
        handler.onHeaders?.(status, raw, () => {}, text);
      }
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
      als.exit(() =>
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
