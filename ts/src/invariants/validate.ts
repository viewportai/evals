/**
 * `invariant/v1` validation through core's `parseInvariants` (`@viewportai/core/invariants`), the same validator
 * HITL uses (did-you-mean included), so a document loads identically in both packages. Evals adds only what is
 * its own: `{ file }` references in `expect.invariants` and duplicate names across a mixed list. Identical in Python
 * (`_invariants/validate.py`).
 */
import {
  formatValue,
  jsonType,
  MATCHER_OPERATORS,
  type MatcherOperator,
  SpecError,
  type SpecIssue,
} from "@viewportai/core";
import { type ParsedInvariant, parseInvariants } from "@viewportai/core/invariants";
import { isPlainObject, joinPath } from "../util.js";

/** Matcher operators allowed in selectors: everything but `judge` (an invariant must decide without IO). */
export const SELECTOR_OPERATORS: readonly MatcherOperator[] = MATCHER_OPERATORS.filter((o) => o !== "judge");

export const typeName = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : jsonType(v));

type Out = SpecIssue[];

// ---------------------------------------------------------------- core, re-rooted at an Evals path

/**
 * Parse with core and move its issue paths under Evals' paths: `[k]...` goes under `rootOf(k)`, a path without an
 * index (the list itself) under `rootOf(-1)`.
 */
function parseAt(items: unknown, rootOf: (k: number) => string): { parsed?: ParsedInvariant[]; issues: Out } {
  try {
    return { parsed: parseInvariants(items), issues: [] };
  } catch (err) {
    if (!(err instanceof SpecError)) throw err;
    return { issues: err.issues.map((i) => ({ ...i, path: reroot(i.path, rootOf) })) };
  }
}

function reroot(path: string, rootOf: (k: number) => string): string {
  const m = /^\[(\d+)\]\.?/.exec(path);
  return m ? joinPath(rootOf(Number(m[1])), path.slice(m[0].length)) : joinPath(rootOf(-1), path);
}

/** Second and later uses of a name, reported at that invariant's `name`. */
export function duplicateNameIssues(items: readonly unknown[], at: string, out: Out = []): Out {
  const seen = new Set<string>();
  items.forEach((inv, i) => {
    const name = isPlainObject(inv) ? inv.name : undefined;
    if (typeof name !== "string") return;
    if (seen.has(name))
      out.push({ path: `${at}[${i}].name`, code: "duplicate_name", message: `invariant "${name}" is defined twice` });
    else seen.add(name);
  });
  return out;
}

/** A list of invariant documents (an `invariants:` key). Every issue, in document order. */
export function invariantListIssues(v: unknown, at: string): Out {
  return parseAt(v, (k) => (k < 0 ? at : `${at}[${k}]`)).issues;
}

/** One invariant or a list as given in code, validated. */
export function invariantIssues(v: unknown, at: string): Out {
  return parseAt([v], () => at).issues;
}

const fileRef = (v: unknown): v is { file: unknown } => isPlainObject(v) && "file" in v && Object.keys(v).length === 1;

function fileRefIssues(v: { file: unknown }, at: string, out: Out): void {
  if (typeof v.file !== "string" || v.file.length === 0) {
    out.push({
      path: joinPath(at, "file"),
      code: typeof v.file === "string" ? "min_length" : "type",
      message: `expected a path to a YAML file with an invariants: list, got ${formatValue(v.file)}`,
    });
  }
}

/** `expect.invariants`: a list of invariants and `{ file }` references, or one `{ file }` reference. */
export function expectInvariantsIssues(v: unknown, at: string, out: Out): void {
  if (fileRef(v)) return fileRefIssues(v, at, out);
  if (!Array.isArray(v)) {
    out.push({ path: at, code: "type", message: `expected a list of invariants or { file }, got ${typeName(v)}` });
    return;
  }
  const docs: unknown[] = [];
  const where: number[] = [];
  v.forEach((item, i) => {
    if (fileRef(item)) fileRefIssues(item, `${at}[${i}]`, out);
    else {
      docs.push(item);
      where.push(i);
    }
  });
  const { issues } = parseAt(docs, (k) => (k < 0 ? at : `${at}[${where[k]}]`));
  // Core reports duplicate names too; Evals reports them across the whole mixed list instead.
  out.push(...issues.filter((i) => i.code !== "duplicate_name"));
  duplicateNameIssues(v, at, out);
}

/** Load-time warnings from core (never errors), e.g. `invariant.uncorrelated`, under `at`. */
export function invariantWarnings(items: readonly unknown[], at: string): SpecIssue[] {
  const { parsed } = parseAt(items, () => at);
  return (parsed ?? []).flatMap((p) =>
    p.warnings.map((w) => ({ path: reroot(w.path, (k) => `${at}[${k}]`), code: w.code, message: w.message })),
  );
}
