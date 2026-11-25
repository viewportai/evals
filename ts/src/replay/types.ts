import type { JsonValue } from "./key.js";

export type { JsonValue };

/**
 * How a session treats model traffic.
 * - `replay`: serve recorded responses; an unmatched request throws `ReplayMissError`.
 * - `auto`: serve recorded responses; call the provider and record when nothing matches.
 * - `record`: call the provider for every request and record it, ignoring existing exchanges.
 * - `passthrough`: call the provider; record nothing.
 */
export type ReplayMode = "record" | "replay" | "auto" | "passthrough";

/** One server-sent event of a streamed response. */
export interface SseEvent {
  event?: string;
  data?: string;
}

/** One recorded model call, exactly as stored in `test/fixture/v1` `runs[].exchanges[]`. */
export interface Exchange {
  /** `sha256:<hex>` of the canonical match key. */
  key: string;
  method: string;
  host: string;
  /** Path plus query string, with credential query parameters redacted. */
  path: string;
  request: {
    /** Normalized, redacted request body: JSON, a string for non-JSON, or absent when empty. */
    body?: JsonValue;
  };
  response: {
    status: number;
    /** Only `content-type` is ever stored. */
    headers?: Record<string, string>;
    /** JSON body, or a string for non-JSON. Absent for streamed or empty responses. */
    body?: JsonValue;
    /** Server-sent events, for `text/event-stream` responses. */
    events?: SseEvent[];
  };
}

/** A request whose recording could not be found in `replay` mode. */
export interface ReplayMiss {
  key: string;
  method: string;
  host: string;
  path: string;
  message: string;
}

export interface ReplaySessionOptions {
  mode: ReplayMode;
  /** Recorded exchanges, usually a fixture's `runs[i].exchanges`. Ignored in `record` and `passthrough`. */
  exchanges?: readonly Exchange[];
  /** Extra hosts to intercept, on top of the provider defaults. `*` matches one DNS label part. */
  hosts?: readonly string[];
  /** Extra volatile request body fields to drop from the key, as dotted paths (`*` matches any key or index). */
  ignore?: readonly string[];
  /** Final redaction hook, run on every exchange before it is stored. */
  redact?: (exchange: Exchange) => Exchange;
}

/** Transport-neutral request handed to a session by an interceptor. */
export interface WireRequest {
  method: string;
  url: URL;
  body: Uint8Array | null;
}

/** Transport-neutral, fully buffered upstream response. Header names are lowercase. */
export interface WireResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** What an interceptor sends back to the caller: one chunk per SSE event, or one chunk for the whole body. */
export interface ServedResponse {
  status: number;
  headers: Record<string, string>;
  chunks: Uint8Array[];
  /** True when the response came from a recording rather than the provider. */
  replayed: boolean;
}

export type Upstream = (request: WireRequest) => Promise<WireResponse>;
