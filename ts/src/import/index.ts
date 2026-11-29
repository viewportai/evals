/**
 * Production traces to trajectory v1: the library behind `viewport-evals import`. Every tool call keeps its real
 * arguments and result, so `replay: { tools: recorded }` can serve them back.
 *
 * ```ts
 * import { importTraces } from "@viewportai/evals";
 *
 * const [trace] = await importTraces("langfuse:8f2c...");          // keys from LANGFUSE_PUBLIC_KEY / _SECRET_KEY
 * const local = await importTraces("exports/trace.json");          // any supported file, offline
 * ```
 *
 * Sources: `langfuse:<trace id>`, `langsmith:<trace id>`, `braintrust:<root span id>`, or a path. Files are detected
 * from content: a trajectory or a list of them, trajectory JSONL, core trajectory store records, OTLP JSON, Langfuse
 * observations, LangSmith runs, Braintrust spans. A directory is read recursively and its segments stitched.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type JsonValue, sha256Hex, type Trajectory } from "@viewportai/core";
import type { TrajectoryRecord } from "@viewportai/core/store";
import { ViewportEvalsError } from "../errors.js";
import { otlpSpans, trajectoriesFromSpans } from "../otel/index.js";
import { posixRelative } from "../paths.js";
import { maskJson, REDACTED } from "../replay/normalize.js";
import { isPlainObject } from "../util.js";
import { braintrustTraces, isBraintrust } from "./braintrust.js";
import { type ImportedTrace, jsonDepth, MAX_IMPORT_DEPTH, obj } from "./common.js";
import { type FetchLike, fetchTraces, VENDORS, type Vendor } from "./fetch.js";
import { isLangfuse, langfuseTraces } from "./langfuse.js";
import { isLangsmith, langsmithTraces } from "./langsmith.js";
import { isRecord, segmentRecords, splitSegment, tracesFromRecords } from "./segments.js";

export type { ImportedTrace, TraceFormat } from "./common.js";
export { parseTimestamp, promptOf } from "./common.js";
export type { FetchLike } from "./fetch.js";
export { braintrustTraces, langfuseTraces, langsmithTraces };

const fail = (message: string) => new ViewportEvalsError("evals.import_invalid", message);

const isTrajectory = (v: unknown): v is Trajectory =>
  isPlainObject(v) && Array.isArray(v.events) && v.events.every((e) => typeof obj(e).type === "string");

const asTrajectory = (t: Trajectory): ImportedTrace => ({
  ...(typeof t.id === "string" ? { id: t.id } : {}),
  format: "trajectory",
  trajectory: t,
});

/** One parsed JSON document to traces, or undefined when its shape is not one the importers read. */
export function tracesFromDocument(doc: unknown): ImportedTrace[] | undefined {
  if (isTrajectory(doc)) return [asTrajectory(doc)];
  if (Array.isArray(doc) && doc.length > 0 && doc.every(isTrajectory)) return doc.map(asTrajectory);
  if (isPlainObject(doc) && Array.isArray(doc.resourceSpans))
    return trajectoriesFromSpans(otlpSpans(doc)).map(({ traceId, trajectory }) => ({
      id: traceId,
      format: "otlp",
      trajectory: { ...trajectory, id: traceId },
    }));
  if (isBraintrust(doc)) return braintrustTraces(doc);
  if (isLangsmith(doc)) return langsmithTraces(doc);
  if (isLangfuse(doc)) return langfuseTraces(doc);
  if (Array.isArray(doc) && doc.length > 0 && doc.every(isRecord)) return tracesFromRecords(doc, "records");
  return undefined;
}

/**
 * JSONL lines. A torn final line (a store writer that crashed mid-line) is dropped when every other line is a
 * trajectory store record; anywhere else, invalid JSON is an error.
 */
function jsonLines(text: string, name: string): unknown[] {
  const lines = text.split(/\r?\n/);
  const out: unknown[] = [];
  let torn: number | undefined;
  lines.forEach((line, i) => {
    if (line.trim() === "" || torn !== undefined) {
      if (torn !== undefined && line.trim() !== "") throw fail(`${name}:${torn + 1}: invalid JSON`);
      return;
    }
    try {
      out.push(JSON.parse(line));
    } catch {
      torn = i;
    }
  });
  if (torn !== undefined && !(out.length > 0 && out.every(isRecord))) throw fail(`${name}:${torn + 1}: invalid JSON`);
  return out;
}

/** The records a file contributes to a directory import, or its traces when it is a whole document. */
function readText(text: string, name: string): { records?: TrajectoryRecord[]; traces?: ImportedTrace[] } {
  const trimmed = text.trim();
  if (trimmed === "") throw fail(`${name}: empty file`);
  if (jsonDepth(trimmed) > MAX_IMPORT_DEPTH) throw fail(`${name}: JSON nested deeper than ${MAX_IMPORT_DEPTH} levels`);
  let whole: unknown;
  let parsed = false;
  try {
    whole = JSON.parse(trimmed);
    parsed = true;
  } catch {
    parsed = false;
  }
  if (parsed) {
    const traces = tracesFromDocument(whole);
    if (!traces) throw fail(`${name}: not a trajectory, OTLP JSON, or a Langfuse, LangSmith or Braintrust export`);
    if (!traces.length)
      throw fail(
        isPlainObject(whole) && Array.isArray(whole.resourceSpans)
          ? `${name}: no GenAI spans (gen_ai.operation.name chat, execute_tool, invoke_agent) found`
          : `${name}: no traces found`,
      );
    return { traces };
  }
  const lines = jsonLines(trimmed, name);
  if (lines.length > 0 && lines.every(isRecord)) return { records: lines };
  const segment = splitSegment(lines);
  if (segment) return { records: segmentRecords(segment.header, segment.events, name) };
  const traces = tracesFromDocument(lines);
  if (!traces?.length)
    throw fail(
      `${name}: JSONL must be trajectory store records, a header line without "events" then one event per line, or vendor records`,
    );
  return { traces };
}

/** Parse one file's text into traces. */
export function parseTraces(text: string, name = "<input>"): ImportedTrace[] {
  const { records, traces } = readText(text, name);
  return traces ?? tracesFromRecords(records as TrajectoryRecord[], segmentsOf(records as TrajectoryRecord[]));
}

const segmentsOf = (records: readonly TrajectoryRecord[]) =>
  records.some((r) => r.kind === "start") ? ("records" as const) : ("segments" as const);

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(p)));
    else if (/\.(json|jsonl|ndjson)$/.test(entry.name)) out.push(p);
  }
  return out;
}

/**
 * A directory: every `.json`, `.jsonl` and `.ndjson` file under it (sorted by path, dotfiles skipped). Segments and
 * store records from all files are stitched together per trajectory id; whole documents add their own traces.
 */
async function readDirectory(dir: string): Promise<ImportedTrace[]> {
  // Sorted by the POSIX relative name, so the order (and the stitched traces) is the same on every OS.
  const files = (await filesUnder(dir))
    .map((file) => ({ file, name: posixRelative(dir, file) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!files.length) throw fail(`${dir}: no .json or .jsonl files`);
  const records: TrajectoryRecord[] = [];
  const traces: ImportedTrace[] = [];
  for (const { file, name } of files) {
    const got = readText(await readFile(file, "utf8"), name);
    if (got.records) records.push(...got.records);
    if (got.traces) traces.push(...got.traces);
  }
  return [...(records.length ? tracesFromRecords(records, segmentsOf(records)) : []), ...traces];
}

/**
 * Key segments whose values are always redacted. A key is split into segments (on `-`, `_`, spaces and camelCase
 * boundaries, lowercased) and redacted when one segment is in this list: `db_password`, `X-Auth-Token` and
 * `auth_header` match; `author` and `session_id` do not. Same lists in Python (spec/conformance/import).
 */
export const REDACT_KEY_SEGMENTS: readonly string[] = [
  "secret",
  "password",
  "passwd",
  "pwd",
  "token",
  "credential",
  "credentials",
  "cookie",
  "authorization",
  "auth",
];

/** Compound names redacted wherever they appear in a key, compared without separators: `clientSecret`, `x-api-key`. */
export const REDACT_KEY_COMPOUNDS: readonly string[] = [
  "api_key",
  "apikey",
  "private_key",
  "privatekey",
  "client_secret",
  "access_key",
  "secret_key",
];

/** A key's segments: camelCase split (`clientSecret`, `APIKey`), lowercased, split on every non-alphanumeric run. */
export function keySegments(k: string): string[] {
  return k
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((s) => s !== "");
}

const SEGMENTS = new Set(REDACT_KEY_SEGMENTS);
const COMPOUNDS = [...new Set(REDACT_KEY_COMPOUNDS.map((c) => c.replace(/_/g, "")))];

/** Whether import redacts the value under key `k`: a credential segment or compound, or one of `extra` exactly. */
export function isRedactedKey(k: string, extra: ReadonlySet<string> = new Set()): boolean {
  if (extra.has(k.toLowerCase())) return true;
  const segments = keySegments(k);
  if (segments.some((s) => SEGMENTS.has(s))) return true;
  const compact = segments.join("");
  return COMPOUNDS.some((c) => compact.includes(c));
}

/** Core's marker for a `writeOnly` tool argument: already redacted, and kept so tool stubs can still match it. */
const isMarker = (v: unknown): boolean => typeof v === "string" && /^\[redacted hmac:[0-9a-f]{12}\]$/.test(v);

/**
 * A redacted copy: values under a key with a credential segment or compound (`REDACT_KEY_SEGMENTS`,
 * `REDACT_KEY_COMPOUNDS`) or equal to one of `keys` (case-insensitively) become `[REDACTED]`, except core secret
 * markers, which stay as they are; the value masks fixtures use (API keys, bearer tokens, URL credentials) run over
 * every string.
 */
export function redactTrajectory(t: Trajectory, keys: readonly string[] = []): Trajectory {
  const extra = new Set(keys.map((k) => k.toLowerCase()));
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (isPlainObject(v)) {
      const out: Record<string, unknown> = {};
      // A core secret marker ([redacted hmac:...]) is already redacted and stays as is, so stubs still match it.
      for (const [k, x] of Object.entries(v)) out[k] = isRedactedKey(k, extra) && !isMarker(x) ? REDACTED : walk(x);
      return out;
    }
    return v;
  };
  return maskJson(walk(t) as JsonValue) as unknown as Trajectory;
}

/**
 * `n` traces picked by `sha256(id)` order: deterministic, independent of the export's order, and a larger `n`
 * keeps every trace a smaller one picked. Kept in their original order.
 */
export function sampleTraces(traces: readonly ImportedTrace[], n: number): ImportedTrace[] {
  if (!Number.isInteger(n) || n < 1) throw fail(`--sample takes a positive integer, got ${n}`);
  const keyed = traces.map((t, i) => ({ t, i, key: sha256Hex(t.id ?? t.trajectory.id ?? String(i)) }));
  const picked = new Set(
    [...keyed]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i))
      .slice(0, n)
      .map((k) => k.i),
  );
  return keyed.filter((k) => picked.has(k.i)).map((k) => k.t);
}

export interface ImportOptions {
  /** Resolves relative paths. Default: `process.cwd()`. */
  cwd?: string;
  /** API keys and endpoints for online sources. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: FetchLike;
  /** Extra keys to redact, matched exactly and case-insensitively (the default fragments always apply). */
  redact?: readonly string[];
}

/** The vendor and trace id of `langfuse:<id>`-style sources, or undefined for a path. */
export function parseSource(source: string): { vendor: Vendor; id: string } | undefined {
  const m = /^([a-z]+):(.+)$/.exec(source);
  if (!m || !VENDORS.includes(m[1] as Vendor)) return undefined;
  return { vendor: m[1] as Vendor, id: m[2] as string };
}

/** Import traces from a vendor, a file or a directory, redacted. */
export async function importTraces(source: string, options: ImportOptions = {}): Promise<ImportedTrace[]> {
  const ref = parseSource(source);
  let traces: ImportedTrace[];
  if (ref) {
    traces = await fetchTraces(ref.vendor, ref.id, {
      env: options.env ?? process.env,
      fetch: options.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    });
  } else {
    const path = resolve(options.cwd ?? process.cwd(), source);
    let isDir: boolean;
    try {
      isDir = (await stat(path)).isDirectory();
    } catch {
      throw fail(`${source}: no such file or directory (online sources are langfuse:, langsmith:, braintrust:)`);
    }
    traces = isDir ? await readDirectory(path) : parseTraces(await readFile(path, "utf8"), source);
  }
  return traces.map((t) => ({ ...t, trajectory: redactTrajectory(t.trajectory, options.redact) }));
}
