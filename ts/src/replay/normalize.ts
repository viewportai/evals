/**
 * Request normalization shared by every interceptor: which hosts are intercepted, how a request becomes a match
 * key, and what is masked before anything is stored. The Python twin is `_replay/normalize.py`; keep them in step.
 */

import type { JsonValue } from "./key.js";

/**
 * Provider hosts recorded and replayed by default. `*` matches one DNS label part (no dots). Self-hosted gateways
 * (LiteLLM, a private Portkey, vLLM) have no fixed host: add theirs to `replay.hosts`, or `wrap()` the client, which
 * registers its base URL host. The Python twin lists the same hosts in the same order.
 */
export const DEFAULT_HOSTS: readonly string[] = [
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "*.openai.azure.com",
  "*.services.ai.azure.com",
  "*.cognitiveservices.azure.com",
  "*.models.ai.azure.com",
  "*.*.models.ai.azure.com",
  "models.inference.ai.azure.com",
  "bedrock-runtime.*.amazonaws.com",
  "bedrock-runtime-fips.*.amazonaws.com",
  "aiplatform.googleapis.com",
  "*-aiplatform.googleapis.com",
  "openrouter.ai",
  "api.portkey.ai",
  "aigw.portkey.ai",
  "api.groq.com",
  "api.mistral.ai",
  "api.together.xyz",
  "api.together.ai",
  "us-api.together.ai",
  "api.fireworks.ai",
  "api.deepseek.com",
  "api.x.ai",
  "api.cerebras.ai",
];

/** Request body fields that change between identical calls and never belong in the key. */
export const DEFAULT_IGNORE: readonly string[] = ["user", "stream_options", "metadata.user_id"];

export const REDACTED = "[REDACTED]";

/** Query parameters whose values are credentials (compared case-insensitively). */
const SECRET_QUERY_PARAMS = new Set(["key", "api_key", "api-key", "apikey", "access_token", "token"]);

/**
 * Credential shapes masked wherever they appear in a stored string. The same patterns, in the same order, live in
 * the Python twin and are pinned by spec/conformance/replay/redact.yaml. Explicit character classes rather than `\s`
 * keep both regex engines in agreement. A replacement's `$1` is the part kept before the secret (a URL's scheme, a
 * secret's name).
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // URL credentials: scheme://user:password@host keeps the scheme and host.
  [/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^ \t\r\n\/:@]+:[^ \t\r\n\/@]+@/g, `$1${REDACTED}@`],
  // OpenAI (sk-, sk-proj-) and Anthropic (sk-ant-) keys.
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  // Stripe secret and restricted keys, live and test (a test key still unlocks test-mode data), and webhook signing
  // secrets. Obvious placeholders (YOUR, EXAMPLE, example, xxxx in the key) stay readable.
  [
    /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_(?![A-Za-z0-9]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9]{10,}/g,
    REDACTED,
  ],
  [/(?<![A-Za-z0-9])whsec_(?![A-Za-z0-9+/=]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9+/=]{16,}/g, REDACTED],
  // GitHub tokens: personal (ghp_), OAuth (gho_), user-to-server (ghu_), server (ghs_), refresh (ghr_), fine-grained.
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/g, REDACTED],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}/g, REDACTED],
  // Slack bot, app, user and refresh tokens.
  [/(?<![A-Za-z0-9])xox[abpr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  // Groq (gsk_), xAI (xai-) and Hugging Face (hf_) keys.
  [/(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{20,}/g, REDACTED],
  [/(?<![A-Za-z0-9])xai-[A-Za-z0-9]{20,}/g, REDACTED],
  [/(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g, REDACTED],
  // Google OAuth access tokens.
  [/(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20,}/g, REDACTED],
  // JSON Web Tokens: header.payload.signature, both JSON parts base64url of an object.
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, REDACTED],
  // Bearer tokens, except obvious placeholders (Bearer YOUR_API_KEY).
  [/Bearer[ \t]+(?!YOUR_|<)[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`],
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g, REDACTED],
  // AWS secret access keys (40 characters of base64) only where they are named as one or follow an access key id, so
  // other 40-character strings (hashes, ids) stay readable. Placeholders as above, which keeps AWS's documented
  // example key readable.
  [
    /((?:[Ss]ecret[_-]?[Aa]ccess[_-]?[Kk]ey|SECRET[_-]?ACCESS[_-]?KEY)["']?[ \t]*[:=][ \t]*["']?)(?![A-Za-z0-9/+]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g,
    `$1${REDACTED}`,
  ],
  [
    /((?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}[^A-Za-z0-9/+]{1,8})(?![A-Za-z0-9/+]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g,
    `$1${REDACTED}`,
  ],
  // AWS access key ids: long-term (AKIA) and temporary (ASIA).
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}/g, REDACTED],
];

export type HostMatcher = (url: URL) => boolean;
/** Match a bare host (no brackets) and port. */
export type HostPortMatcher = (host: string, port: number) => boolean;

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Whether a host (name or address, IPv6 with or without brackets) is the loopback interface. */
export const isLoopback = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || LOOPBACK_V4.test(h);
};

/**
 * Compile host patterns to a (host, port) matcher. A pattern with a `:` after its host also matches the port.
 * IPv6 patterns go in brackets (`[::1]:8080`). With `loopbackAlias`, the pattern `localhost` also matches every
 * loopback address, since some transports only see the resolved address.
 */
export function hostPortMatcher(patterns: readonly string[], loopbackAlias = false): HostPortMatcher {
  const compiled = patterns.map((p) => {
    const lower = p.toLowerCase();
    const bracket = lower.startsWith("[") ? lower.indexOf("]") : -1;
    const host = bracket > 0 ? lower.slice(1, bracket) : (lower.split(":")[0] ?? "");
    const portPart = bracket > 0 ? lower.slice(bracket + 1).replace(/^:/, "") : lower.split(":")[1];
    const source = host
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^.:]+");
    return {
      re: new RegExp(`^${source}$`),
      port: portPart === undefined || portPart === "" || portPart === "*" ? undefined : Number(portPart),
      loopback: loopbackAlias && host === "localhost",
    };
  });
  return (rawHost, port) => {
    const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
    return compiled.some(
      (c) => (c.port === undefined || c.port === port) && (c.re.test(host) || (c.loopback && isLoopback(host))),
    );
  };
}

/** A loopback port nothing listens on: a proxy there refuses every connection at once. */
export const BLACKHOLE_PROXY = "http://127.0.0.1:9";

/**
 * Environment for a child process started under strict replay: every proxy variable (both cases, as curl reads
 * only lowercase `http_proxy`) points at a closed loopback port, and `NO_PROXY` lists the allowed hosts, ports
 * dropped, `*.example.com` as `.example.com`, `localhost` with its loopback addresses. Pinned by
 * spec/conformance/replay/child-env.yaml.
 */
export function blackholeEnv(allowHosts: readonly string[]): Record<string, string> {
  const exempt: string[] = [];
  for (const pattern of allowHosts) {
    const lower = pattern.toLowerCase();
    const bracket = lower.startsWith("[") ? lower.indexOf("]") : -1;
    const host = bracket > 0 ? lower.slice(1, bracket) : (lower.split(":")[0] ?? "");
    if (host === "localhost") exempt.push("localhost", "127.0.0.1", "::1");
    else if (host.startsWith("*.") && !host.slice(2).includes("*")) exempt.push(host.slice(1));
    else if (host !== "" && !host.includes("*")) exempt.push(host);
  }
  const noProxy = [...new Set(exempt)].join(",");
  const env: Record<string, string> = {};
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[name] = BLACKHOLE_PROXY;
    env[name.toLowerCase()] = BLACKHOLE_PROXY;
  }
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

/** The default port of a URL scheme. */
export const defaultPort = (protocol: string): number => (protocol === "https:" || protocol === "wss:" ? 443 : 80);

/** Compile host patterns to a URL matcher. A pattern with a `:` also matches the port. */
export function hostMatcher(patterns: readonly string[], loopbackAlias = false): HostMatcher {
  const match = hostPortMatcher(patterns, loopbackAlias);
  return (url) => match(url.hostname, url.port === "" ? defaultPort(url.protocol) : Number(url.port));
}

/**
 * What strict replay does with a connection attempt: `serve` it from the session (a provider host), `allow` it
 * (listed in `replay.allow_hosts`), or `block` it. Outside strict replay nothing is blocked.
 */
export type Egress = "serve" | "allow" | "block";

export function egressDecision(
  host: string,
  port: number,
  matchProvider: HostPortMatcher,
  matchAllow: HostPortMatcher,
  strict: boolean,
): Egress {
  if (matchProvider(host, port)) return "serve";
  if (!strict || matchAllow(host, port)) return "allow";
  return "block";
}

/** Mask credential-shaped substrings. */
export function maskSecrets(s: string): string {
  let out = s;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** A deep copy of any JSON-like value with every string masked. Records (trajectories, payloads) are not mutated. */
export function maskDeep<T>(value: T): T {
  if (typeof value === "string") return maskSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskDeep(v);
    return out as T;
  }
  return value;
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
const strictDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

/** UTF-8 text of a body, with invalid bytes replaced (U+FFFD) and any BOM kept. */
export function decodeUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** UTF-8 text of a body, or `undefined` when the bytes are not valid UTF-8. */
export function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return strictDecoder.decode(bytes);
  } catch {
    return undefined;
  }
}

const TEXTUAL_TYPE =
  /^(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded|x-ndjson|jsonl|graphql)\b|[a-z]+\/[a-z0-9.+-]*\+(?:json|xml)\b)/;

/** Whether a response with this content type is text. No content type counts as text; the bytes decide. */
export const isTextualType = (contentType: string | undefined): boolean =>
  contentType === undefined || TEXTUAL_TYPE.test(contentType.trim().toLowerCase());

const NUMBER_TOKEN = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

/**
 * Whether every number in a JSON text survives a parse and print unchanged (ECMAScript number printing). `1.0`,
 * `1e5` and integers past 2^53 do not, so a body holding them is stored as its raw text and served byte for byte.
 */
export function jsonNumbersLossless(text: string): boolean {
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      NUMBER_TOKEN.lastIndex = i;
      const m = NUMBER_TOKEN.exec(text);
      if (m === null) return false;
      if (String(Number(m[0])) !== m[0]) return false;
      i += m[0].length - 1;
    }
  }
  return true;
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
