/**
 * Request normalization shared by every interceptor: which hosts are intercepted, how a request becomes a match
 * key, and what is masked before anything is stored. The Python twin is `_replay/normalize.py`; keep them in step.
 */

import type { JsonValue } from "./key.js";

/** Provider hosts intercepted by default. `*` matches one DNS label part (no dots). */
export const DEFAULT_HOSTS: readonly string[] = [
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "*.openai.azure.com",
  "bedrock-runtime.*.amazonaws.com",
  "*-aiplatform.googleapis.com",
];

/** Request body fields that change between identical calls and never belong in the key. */
export const DEFAULT_IGNORE: readonly string[] = ["user", "stream_options", "metadata.user_id"];

export const REDACTED = "[REDACTED]";

/** Query parameters whose values are credentials (compared case-insensitively). */
const SECRET_QUERY_PARAMS = new Set(["key", "api_key", "api-key", "apikey", "access_token", "token"]);

/**
 * Credential shapes masked wherever they appear in a stored string. The same patterns, in the same order, live in
 * the Python twin. `[ \t]` rather than `\s` keeps both regex engines in agreement.
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/Bearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`],
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g, REDACTED],
  [/(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/g, REDACTED],
];

export type HostMatcher = (url: URL) => boolean;

/** Compile host patterns. A pattern with a `:` also matches the port. */
export function hostMatcher(patterns: readonly string[]): HostMatcher {
  const compiled = patterns.map((p) => {
    const lower = p.toLowerCase();
    const source = lower
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^.:]+");
    return { withPort: lower.includes(":"), re: new RegExp(`^${source}$`) };
  });
  return (url) => {
    const host = url.hostname.toLowerCase();
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return compiled.some(({ withPort, re }) => re.test(withPort ? `${host}:${port}` : host));
  };
}

/** Mask credential-shaped substrings. */
export function maskSecrets(s: string): string {
  let out = s;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** Mask every string in a JSON value, in place, and return it. */
export function maskJson(value: JsonValue): JsonValue {
  if (typeof value === "string") return maskSecrets(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = maskJson(value[i] as JsonValue);
    return value;
  }
  if (value !== null && typeof value === "object") {
    for (const k of Object.keys(value)) value[k] = maskJson(value[k] as JsonValue);
  }
  return value;
}

/** `pathname?query` with credential query values replaced. Parameter order and encoding are kept. */
export function redactPath(pathname: string, search: string): string {
  if (search === "" || search === "?") return pathname;
  const params = search
    .slice(1)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const name = eq === -1 ? pair : pair.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name.replace(/\+/g, " "));
      } catch {
        // keep the raw name
      }
      return SECRET_QUERY_PARAMS.has(decoded.toLowerCase()) ? `${name}=${REDACTED}` : pair;
    });
  return `${pathname}?${params.join("&")}`;
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** UTF-8 text of a body, with invalid bytes replaced (U+FFFD) and any BOM kept. */
export function decodeUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** Parse a request or response body: JSON when it parses, the text otherwise, `undefined` when empty. */
export function parseBody(bytes: Uint8Array | null): JsonValue | undefined {
  if (bytes === null || bytes.length === 0) return undefined;
  const text = decodeUtf8(bytes);
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/** Delete a dotted path from a JSON value in place. `*` matches every key or index; array items are never removed. */
export function removePath(value: JsonValue, segments: readonly string[]): void {
  const [head, ...rest] = segments;
  if (head === undefined || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    if (rest.length === 0) return;
    if (head === "*") for (const item of value) removePath(item, rest);
    else if (/^\d+$/.test(head)) {
      const item = value[Number(head)];
      if (item !== undefined) removePath(item, rest);
    }
    return;
  }
  const keys = head === "*" ? Object.keys(value) : Object.hasOwn(value, head) ? [head] : [];
  for (const k of keys) {
    if (rest.length === 0) delete value[k];
    else removePath(value[k] as JsonValue, rest);
  }
}

export interface NormalizedRequest {
  method: string;
  host: string;
  path: string;
  /** `null` when the request had no body. */
  body: JsonValue;
}

/** Turn a wire request into the parts of its match key: volatile fields dropped, credentials masked. */
export function normalizeRequest(
  method: string,
  url: URL,
  body: Uint8Array | null,
  ignore: readonly string[],
): NormalizedRequest {
  const parsed = parseBody(body);
  let normalized: JsonValue = parsed === undefined ? null : parsed;
  if (normalized !== null && typeof normalized === "object" && !Array.isArray(normalized)) {
    for (const path of ignore) removePath(normalized, path.split("."));
  }
  normalized = maskJson(normalized);
  return {
    method: method.toUpperCase(),
    host: url.hostname.toLowerCase(),
    path: redactPath(url.pathname, url.search),
    body: normalized,
  };
}
