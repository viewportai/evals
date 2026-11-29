/**
 * The recorder/replayer core. Transport-neutral: interceptors (fetch, undici, the proxy) turn their traffic into a
 * `WireRequest`, call `handle`, and stream the `ServedResponse` back. The Python twin is `_replay/session.py`.
 */

import { diffJson } from "./diff.js";
import { ReplayBlockedError, ReplayMissError, ReplayUnusedError } from "./errors.js";
import type { JsonValue } from "./key.js";
import { matchKey, stableJson } from "./key.js";
import type { Egress, HostPortMatcher, NormalizedRequest } from "./normalize.js";
import {
  DEFAULT_HOSTS,
  DEFAULT_IGNORE,
  decodeUtf8Strict,
  defaultPort,
  egressDecision,
  hostPortMatcher,
  isLoopback,
  isTextualType,
  jsonNumbersLossless,
  maskJson,
  maskSecrets,
  normalizeRequest,
  removePath,
} from "./normalize.js";
import { formatSseEvent, parseSse } from "./sse.js";
import { maskStreamEvents } from "./stream-mask.js";
import type {
  Exchange,
  ReplayBlocked,
  ReplayMiss,
  ReplayMode,
  ReplaySessionOptions,
  ServedResponse,
  Upstream,
  WireRequest,
  WireResponse,
} from "./types.js";

const MODES: readonly ReplayMode[] = ["record", "replay", "auto", "passthrough"];
const encoder = new TextEncoder();

/** Transient failures are served to the caller but never stored, so a replay does not re-enact provider hiccups. */
export const isTransientStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const route = (e: { method: string; host: string; path: string }): string => `${e.method} ${e.host}${e.path}`;

export class ReplaySession {
  readonly mode: ReplayMode;
  readonly #recorded: readonly Exchange[];
  /** Queues of indexes into `#recorded`, per key, in recorded order. */
  readonly #queues = new Map<string, number[]>();
  readonly #used = new Set<number>();
  readonly #exchanges: Exchange[] = [];
  readonly #misses: ReplayMiss[] = [];
  readonly #blocked: ReplayBlocked[] = [];
  readonly #hosts: string[];
  #matchProvider: HostPortMatcher;
  readonly #matchAllow: HostPortMatcher;
  readonly #allowHosts: readonly string[];
  /** Loopback ports this session serves itself (its node:http proxy): always reachable. */
  readonly #ownPorts = new Set<number>();
  readonly #ignore: readonly string[];
  #openScopes = 0;
  #closed = false;
  readonly #redact: ((exchange: Exchange) => Exchange) | undefined;
  #recordedCount = 0;

  constructor(options: ReplaySessionOptions) {
    if (!MODES.includes(options.mode)) {
      throw new TypeError(`ReplaySession: mode must be one of ${MODES.join(", ")}; got ${String(options.mode)}`);
    }
    this.mode = options.mode;
    this.#hosts = [...DEFAULT_HOSTS, ...(options.hosts ?? [])];
    this.#matchProvider = hostPortMatcher(this.#hosts);
    this.#allowHosts = [...(options.allowHosts ?? [])];
    this.#matchAllow = hostPortMatcher(this.#allowHosts, true);
    this.#ignore = [...DEFAULT_IGNORE, ...(options.ignore ?? [])];
    this.#redact = options.redact;
    const usesRecordings = this.mode === "replay" || this.mode === "auto";
    this.#recorded = usesRecordings ? [...(options.exchanges ?? [])] : [];
    for (const [index, exchange] of this.#recorded.entries()) {
      this.#enqueue(exchange.key, index);
      // Also index under the key recomputed with today's ignore list, so adding an `ignore` path does not force a
      // re-record. The stored key still wins when both exist.
      const recomputed = this.#rekey(exchange);
      if (recomputed !== exchange.key) this.#enqueue(recomputed, index);
    }
  }

  /** Exchanges this session used or recorded, in the order they completed: what a fixture should store. */
  get exchanges(): readonly Exchange[] {
    return this.#exchanges;
  }

  /** Requests that found no recording in `replay` mode. */
  get misses(): readonly ReplayMiss[] {
    return this.#misses;
  }

  /** Connections strict replay refused. Any entry fails the run, even when the agent caught the error. */
  get blocked(): readonly ReplayBlocked[] {
    return this.#blocked;
  }

  /** The hosts strict replay lets through (`allowHosts`). */
  get allowHosts(): readonly string[] {
    return this.#allowHosts;
  }

  /** True once every scope this session opened has ended. Its late traffic (timers, stray promises) is refused. */
  get closed(): boolean {
    return this.#closed;
  }

  /** A scope opened (`withReplay` calls this). */
  open(): void {
    this.#openScopes++;
    this.#closed = false;
  }

  /** A scope ended. When the last one ends the session closes. */
  release(): void {
    this.#openScopes = Math.max(0, this.#openScopes - 1);
    if (this.#openScopes === 0) this.#closed = true;
  }

  /** True in `replay` mode: nothing without a recording reaches the network. */
  get strict(): boolean {
    return this.mode === "replay";
  }

  /** Real provider calls made through this session. Anything above zero spent money. */
  get recordedCount(): number {
    return this.#recordedCount;
  }

  /** Recorded exchanges never requested so far. */
  get unused(): readonly Exchange[] {
    return this.#recorded.filter((_e, i) => !this.#used.has(i));
  }

  /** Whether an interceptor should hand this URL to the session. Non-provider hosts and `passthrough` stay live. */
  matches(url: URL): boolean {
    return this.egress(url.hostname, url.port === "" ? defaultPort(url.protocol) : Number(url.port)) === "serve";
  }

  /** What to do with a connection to `host:port`: serve it here, let it through, or block it (strict replay). */
  egress(host: string, port: number): Egress {
    // After its scope ends a recording session has nowhere to store an exchange, and a strict one must not leak.
    if (this.#closed && this.mode !== "passthrough") return "block";
    if (this.mode === "passthrough") return "allow";
    if (isLoopback(host) && this.#ownPorts.has(port)) return "allow";
    return egressDecision(host, port, this.#matchProvider, this.#matchAllow, this.strict);
  }

  /**
   * Where the replay proxy may send a request for `host:port`, whatever the mode: `serve` a provider host through
   * `handle`, `allow` an allow-listed host live (never stored), or `block` anything else. The proxy is reachable
   * from other local processes, so it never relays to an arbitrary host.
   */
  proxyEgress(host: string, port: number): Egress {
    if (this.#matchProvider(host, port)) return "serve";
    if (this.#matchAllow(host, port)) return "allow";
    return "block";
  }

  /**
   * Record and replay this host too (a `wrap()`ed client registers its base URL host). Accepts a host pattern or a
   * URL; a no-op for hosts already covered.
   */
  addHost(hostOrUrl: string | URL): void {
    let host: string;
    try {
      const url = typeof hostOrUrl === "string" && !hostOrUrl.includes("://") ? undefined : new URL(hostOrUrl);
      host = url === undefined ? (hostOrUrl as string) : url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;
    } catch {
      return;
    }
    if (host === "" || this.#hosts.includes(host)) return;
    this.#hosts.push(host);
    this.#matchProvider = hostPortMatcher(this.#hosts);
  }

  /** Let connections to this loopback port through: the session's own proxy. */
  allowOwnPort(port: number): void {
    this.#ownPorts.add(port);
  }

  /** True when a replay proxy serves this session (child processes then keep 127.0.0.1 reachable). */
  get hasOwnProxy(): boolean {
    return this.#ownPorts.size > 0;
  }

  /** Count a refused connection and return the error to raise in the caller. */
  block(host: string, port: number, transport: string): ReplayBlockedError {
    const error = new ReplayBlockedError(host.replace(/^\[|\]$/g, ""), port, transport, this.#closed);
    this.#blocked.push({ host: error.host, port, transport, message: error.message });
    return error;
  }

  /** Throw `ReplayUnusedError` when recorded exchanges were never requested (the agent made fewer calls). */
  assertConsumed(): void {
    const unused = this.unused;
    if (unused.length === 0) return;
    const list = unused.slice(0, 5).map(route).join(", ");
    const more = unused.length > 5 ? `, and ${unused.length - 5} more` : "";
    throw new ReplayUnusedError(
      `${unused.length} recorded model ${unused.length === 1 ? "call was" : "calls were"} never requested: ${list}${more}`,
      unused.length,
    );
  }

  /** Serve one request: from a recording, or from `upstream` (recording it unless in `passthrough`). */
  async handle(request: WireRequest, upstream: Upstream): Promise<ServedResponse> {
    const normalized = normalizeRequest(request.method, request.url, request.body, this.#ignore);
    const key = matchKey(normalized);

    if (this.mode === "replay" || this.mode === "auto") {
      const hit = this.#take(key);
      if (hit !== undefined) {
        this.#exchanges.push(hit);
        return serve(hit, true);
      }
      if (this.mode === "replay") {
        const error = this.#missError(key, normalized);
        this.#misses.push({ key, method: error.method, host: error.host, path: error.path, message: error.message });
        throw error;
      }
    }

    const wire = await upstream(request);
    this.#recordedCount++;
    if (this.mode !== "passthrough" && !isTransientStatus(wire.status)) {
      this.#exchanges.push(this.#toExchange(key, normalized, wire));
    }
    // The caller gets exactly what the provider sent; only the stored copy is masked and normalized.
    return serveWire(wire);
  }

  #enqueue(key: string, index: number): void {
    const queue = this.#queues.get(key);
    if (queue === undefined) this.#queues.set(key, [index]);
    else queue.push(index);
  }

  #take(key: string): Exchange | undefined {
    const queue = this.#queues.get(key);
    while (queue !== undefined && queue.length > 0) {
      const next = queue.shift() as number;
      if (!this.#used.has(next)) {
        this.#used.add(next);
        return this.#recorded[next];
      }
    }
    return undefined;
  }

  #rekey(exchange: Exchange): string {
    let body: JsonValue = exchange.request.body === undefined ? null : structuredClone(exchange.request.body);
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      for (const path of this.#ignore) removePath(body, path.split("."));
    }
    body = maskJson(body);
    return matchKey({ method: exchange.method, host: exchange.host, path: exchange.path, body });
  }

  #toExchange(key: string, req: NormalizedRequest, wire: WireResponse): Exchange {
    const response = storedResponse(wire);
    const exchange: Exchange = { key, method: req.method, host: req.host, path: req.path, request: {}, response };
    if (req.body !== null) exchange.request.body = req.body;
    return this.#redact ? this.#redact(exchange) : exchange;
  }

  #missError(key: string, req: NormalizedRequest): ReplayMissError {
    const head = `No recorded model response for ${route(req)} (replay mode).`;
    const tail = `Re-record with mode "record" or "auto" if this change is intentional.`;
    const sameRoute = this.#recorded.filter(
      (e) => e.method === req.method && e.host === req.host && e.path === req.path,
    );
    if (sameRoute.length === 0) {
      const others = this.#recorded.length;
      const detail =
        others === 0
          ? "The fixture has no recorded exchanges."
          : `Nothing was recorded for this endpoint (${others} recorded ${others === 1 ? "exchange" : "exchanges"} for other endpoints).`;
      return new ReplayMissError(`${head}\n${detail}\n${tail}`, key, req.method, req.host, req.path, []);
    }
    let best: { count: number; lines: string[] } | undefined;
    for (const e of sameRoute) {
      const d = diffJson(e.request.body === undefined ? null : e.request.body, req.body);
      if (best === undefined || d.count < best.count) best = d;
    }
    const closest = best as { count: number; lines: string[] };
    if (closest.count === 0) {
      const n = sameRoute.filter((e) => this.#rekey(e) === key || e.key === key).length;
      const detail = `The request matches a recording, but all ${n} recorded ${n === 1 ? "response was" : "responses were"} already used (the agent made more identical calls than when it was recorded).`;
      return new ReplayMissError(`${head}\n${detail}\n${tail}`, key, req.method, req.host, req.path, []);
    }
    const more = closest.count > closest.lines.length ? [`  ... and ${closest.count - closest.lines.length} more`] : [];
    const message = [
      head,
      `Closest recording differs in ${closest.count} ${closest.count === 1 ? "place" : "places"} (recorded -> live):`,
      ...closest.lines.map((l) => `  ${l}`),
      ...more,
      tail,
    ].join("\n");
    return new ReplayMissError(message, key, req.method, req.host, req.path, closest.lines);
  }
}

/**
 * What a connection from the current context may do, given the sessions that govern it (`governingSessions()`):
 * its own session's answer, or for a context with no session, `allow` only when some open strict session allows
 * the host. Session-less traffic is never served.
 */
export function decideEgress(sessions: readonly ReplaySession[], host: string, port: number, own: boolean): Egress {
  if (sessions.length === 0) return "allow";
  if (own) return (sessions[0] as ReplaySession).egress(host, port);
  return sessions.some((s) => s.egress(host, port) === "allow") ? "allow" : "block";
}

/** Count a refused connection on every governing session (so each running case fails) and return the error. */
export function refuse(sessions: readonly ReplaySession[], host: string, port: number, transport: string): Error {
  const errors = sessions.map((s) => s.block(host, port, transport));
  return errors[0] as Error;
}

/**
 * The stored form of an upstream response, masked: SSE as events, masked per content block (`stream-mask.ts`); a
 * UTF-8 text body as JSON when every number survives a round trip, else as its raw text; anything else as base64
 * with `encoding: "base64"`. Only `content-type` is kept. The Python twin is `stored_response`; spec/conformance/replay/storage.yaml pins both.
 */
export function storedResponse(wire: WireResponse): Exchange["response"] {
  const contentType = wire.headers["content-type"];
  const response: Exchange["response"] = { status: wire.status };
  if (contentType !== undefined) response.headers = { "content-type": contentType };
  if (wire.body.length === 0) return response;
  const text = isTextualType(contentType) ? decodeUtf8Strict(wire.body) : undefined;
  if (text === undefined) {
    response.body = Buffer.from(wire.body).toString("base64");
    response.encoding = "base64";
  } else if (contentType?.toLowerCase().startsWith("text/event-stream")) {
    response.events = maskStreamEvents(parseSse(text));
  } else {
    let parsed: JsonValue = text;
    try {
      parsed = JSON.parse(text) as JsonValue;
    } catch {
      // not JSON: stored as text
    }
    // A JSON string literal, or JSON whose numbers would change in a round trip, is stored as its raw text, so a
    // string body is always served verbatim.
    response.body =
      typeof parsed === "string" || (parsed !== null && !jsonNumbersLossless(text))
        ? maskSecrets(text)
        : maskJson(parsed);
  }
  return response;
}

const HOP_BY_HOP = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
  "trailer",
  "upgrade",
]);

/**
 * A live upstream response, served untouched: every header but the hop-by-hop and encoding ones (the body is
 * already decoded), and the exact bytes, split at SSE event boundaries for streams so consumers see events arrive.
 */
export function serveWire(wire: WireResponse): ServedResponse {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(wire.headers)) if (!HOP_BY_HOP.has(name)) headers[name] = value;
  const sse = wire.headers["content-type"]?.toLowerCase().startsWith("text/event-stream") ?? false;
  return { status: wire.status, headers, chunks: sse ? splitEvents(wire.body) : chunk(wire.body), replayed: false };
}

const chunk = (body: Uint8Array): Uint8Array[] => (body.length === 0 ? [] : [body]);

/** Split SSE bytes after each blank line (`\n\n` or `\r\n\r\n`), keeping every byte. */
function splitEvents(body: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i + 1 < body.length; i++) {
    if (body[i] === 10 && body[i + 1] === 10) {
      out.push(body.subarray(start, i + 2));
      start = i + 2;
      i++;
    } else if (body[i] === 13 && body[i + 1] === 10 && body[i + 2] === 13 && body[i + 3] === 10) {
      out.push(body.subarray(start, i + 4));
      start = i + 4;
      i += 3;
    }
  }
  if (start < body.length) out.push(body.subarray(start));
  return out;
}

function defaultContentType(response: Exchange["response"]): string {
  if (response.events !== undefined) return "text/event-stream; charset=utf-8";
  if (response.encoding === "base64") return "application/octet-stream";
  if (typeof response.body === "string") return "text/plain; charset=utf-8";
  return "application/json";
}

/** Render an exchange as wire chunks: one per SSE event, or one for the whole body. */
export function serve(exchange: Exchange, replayed: boolean): ServedResponse {
  const { response } = exchange;
  const headers: Record<string, string> = {};
  const storedType = response.headers?.["content-type"];
  if (storedType !== undefined) headers["content-type"] = storedType;
  else if (response.events !== undefined || response.body !== undefined) {
    headers["content-type"] = defaultContentType(response);
  }
  let chunks: Uint8Array[] = [];
  if (response.events !== undefined) chunks = response.events.map((e) => encoder.encode(formatSseEvent(e)));
  else if (response.body !== undefined) {
    if (response.encoding === "base64" && typeof response.body === "string") {
      chunks = [new Uint8Array(Buffer.from(response.body, "base64"))];
    } else {
      chunks = [encoder.encode(typeof response.body === "string" ? response.body : stableJson(response.body))];
    }
  }
  return { status: response.status, headers, chunks, replayed };
}
