/**
 * Reading the results directory over HTTP. The directory is the API (console/DESIGN.md 7.2): every read is a static
 * file relative to `baseUrl`, and every outcome is a value, never a throw, so screens can render each state.
 */
import type { SchemaKind } from "../contract/types.js";
import { checkSchema } from "../contract/version.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type Load<T> =
  | { state: "loading" }
  | { state: "ok"; data: T }
  | { state: "missing"; url: string }
  | { state: "unsupported"; url: string; found: number; supported: number }
  | { state: "invalid"; url: string; message: string }
  | { state: "error"; url: string; message: string };

export type Settled<T> = Exclude<Load<T>, { state: "loading" }>;

/**
 * Joins a relative path from an index onto a base URL. Indexes carry relative paths only (20.10): an absolute path,
 * a scheme, a backslash, a `..` or `.` segment, or a control character is refused, so a hostile index cannot point
 * the viewer outside the results directory. Each segment is percent-encoded; a trailing `/` is kept.
 */
export function joinPath(base: string, ...parts: string[]): string {
  let out = base.endsWith("/") ? base : `${base}/`;
  parts.forEach((part, i) => {
    if (part === "") return;
    if (!isSafeRelative(part)) throw new UnsafePathError(part);
    const segs = part.split("/");
    const trailing = part.endsWith("/");
    const encoded = segs.filter((s) => s !== "").map((s) => encodeURIComponent(s));
    out += encoded.join("/");
    if (trailing || i < parts.length - 1) out += "/";
  });
  return out;
}

export class UnsafePathError extends Error {
  constructor(readonly path: string) {
    super(`refused path from an index: ${JSON.stringify(path)}`);
    this.name = "UnsafePathError";
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;

export function isSafeRelative(path: string): boolean {
  if (path.startsWith("/") || path.includes("\\") || path.includes("://") || CONTROL.test(path)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return false;
  return path.split("/").every((s) => s !== ".." && s !== ".");
}

type Shape = (doc: Record<string, unknown>) => string | undefined;

const arrayAt =
  (key: string): Shape =>
  (doc) =>
    Array.isArray(doc[key]) ? undefined : `expected an array at "${key}"`;
const objectAt =
  (key: string): Shape =>
  (doc) =>
    typeof doc[key] === "object" && doc[key] !== null && !Array.isArray(doc[key])
      ? undefined
      : `expected an object at "${key}"`;
const stringAt =
  (key: string): Shape =>
  (doc) =>
    typeof doc[key] === "string" ? undefined : `expected a string at "${key}"`;

const kindIs =
  (kind: string): Shape =>
  (doc) =>
    doc.kind === undefined || doc.kind === kind
      ? undefined
      : `expected an index of kind "${kind}", found "${String(doc.kind)}"`;

/** Minimal structural checks per document: enough that screens can trust the fields they index into. */
export const SHAPES = {
  runsIndex: { kind: "index", check: [kindIs("runs"), arrayAt("items")] },
  casesIndex: { kind: "index", check: [kindIs("cases"), arrayAt("items")] },
  attemptsIndex: { kind: "index", check: [kindIs("attempts"), arrayAt("items")] },
  run: { kind: "run", check: [stringAt("id"), stringAt("status")] },
  verdict: { kind: "verdict", check: [stringAt("status"), arrayAt("runs")] },
  report: { kind: "report", check: [arrayAt("verdicts")] },
  world: { kind: "world", check: [objectAt("worlds")] },
  invariants: { kind: "invariants", check: [arrayAt("results")] },
  diff: { kind: "diff", check: [arrayAt("steps")] },
} satisfies Record<string, { kind: SchemaKind; check: Shape[] }>;

export type DocName = keyof typeof SHAPES;

/** Validates a parsed document: `$schema` major first, then the structural checks. */
export function validateDoc<T>(url: string, doc: unknown, name: DocName): Settled<T> {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    return { state: "invalid", url, message: "expected a JSON object" };
  const shape = SHAPES[name];
  const version = checkSchema(doc, shape.kind);
  if (!version.ok) {
    if (version.reason === "newer")
      return { state: "unsupported", url, found: version.found, supported: version.supported };
    return { state: "invalid", url, message: `$schema is ${version.found}, expected ${version.expected}` };
  }
  for (const check of shape.check) {
    const problem = check(doc as Record<string, unknown>);
    if (problem) return { state: "invalid", url, message: problem };
  }
  return { state: "ok", data: doc as T };
}

/** Fetches and validates one JSON document. Never throws. */
export async function loadJson<T>(fetchImpl: FetchLike, url: string, name: DocName): Promise<Settled<T>> {
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { Accept: "application/json" }, cache: "no-store" });
  } catch (err) {
    return { state: "error", url, message: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 404 || res.status === 410) return { state: "missing", url };
  if (!res.ok) return { state: "error", url, message: `HTTP ${res.status}` };
  let doc: unknown;
  try {
    doc = JSON.parse(await res.text());
  } catch {
    return { state: "invalid", url, message: "not valid JSON" };
  }
  return validateDoc<T>(url, doc, name);
}
