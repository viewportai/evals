/**
 * The recorder/replayer core. Transport-neutral: interceptors (fetch, undici, the proxy) turn their traffic into a
 * `WireRequest`, call `handle`, and stream the `ServedResponse` back. The Python twin is `_replay/session.py`.
 */

import { diffJson } from "./diff.js";
import { ReplayMissError, ReplayUnusedError } from "./errors.js";
import type { JsonValue } from "./key.js";
import { matchKey } from "./key.js";
import type { HostMatcher, NormalizedRequest } from "./normalize.js";
import {
  DEFAULT_HOSTS,
  DEFAULT_IGNORE,
  decodeUtf8,
  hostMatcher,
  maskJson,
  maskSecrets,
  normalizeRequest,
  removePath,
} from "./normalize.js";
import { formatSseEvent, parseSse } from "./sse.js";
import type {
  Exchange,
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
  readonly #matchHost: HostMatcher;
  readonly #ignore: readonly string[];
  readonly #redact: ((exchange: Exchange) => Exchange) | undefined;
  #recordedCount = 0;

  constructor(options: ReplaySessionOptions) {
    if (!MODES.includes(options.mode)) {
      throw new TypeError(`ReplaySession: mode must be one of ${MODES.join(", ")}; got ${String(options.mode)}`);
    }
    this.mode = options.mode;
    this.#matchHost = hostMatcher([...DEFAULT_HOSTS, ...(options.hosts ?? [])]);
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
    return this.mode !== "passthrough" && this.#matchHost(url);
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
    const exchange = this.#toExchange(key, normalized, wire);
    if (this.mode !== "passthrough" && !isTransientStatus(wire.status)) this.#exchanges.push(exchange);
    return serve(exchange, false);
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
    const contentType = wire.headers["content-type"];
    const response: Exchange["response"] = { status: wire.status };
    if (contentType !== undefined) response.headers = { "content-type": contentType };
    if (contentType?.toLowerCase().startsWith("text/event-stream")) {
      response.events = parseSse(decodeUtf8(wire.body)).map((e) =>
        e.data === undefined ? e : { ...e, data: maskSecrets(e.data) },
      );
    } else if (wire.body.length > 0) {
      const text = decodeUtf8(wire.body);
      let parsed: JsonValue = text;
      try {
        parsed = JSON.parse(text) as JsonValue;
      } catch {
        // not JSON: stored as text
      }
      // A JSON string literal is stored as its raw text, so "a string body is served verbatim" always holds.
      response.body = typeof parsed === "string" ? maskSecrets(text) : maskJson(parsed);
    }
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

function defaultContentType(exchange: Exchange): string {
  if (exchange.response.events !== undefined) return "text/event-stream; charset=utf-8";
  if (typeof exchange.response.body === "string") return "text/plain; charset=utf-8";
  return "application/json";
}

/** Render an exchange as wire chunks: one per SSE event, or one for the whole body. */
export function serve(exchange: Exchange, replayed: boolean): ServedResponse {
  const { response } = exchange;
  const headers: Record<string, string> = {};
  const storedType = response.headers?.["content-type"];
  if (storedType !== undefined) headers["content-type"] = storedType;
  else if (response.events !== undefined || response.body !== undefined) {
    headers["content-type"] = defaultContentType(exchange);
  }
  let chunks: Uint8Array[] = [];
  if (response.events !== undefined) chunks = response.events.map((e) => encoder.encode(formatSseEvent(e)));
  else if (response.body !== undefined) {
    const text = typeof response.body === "string" ? response.body : JSON.stringify(response.body);
    chunks = [encoder.encode(text)];
  }
  return { status: response.status, headers, chunks, replayed };
}
