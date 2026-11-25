/**
 * Invariants from files and from code. A policy file is a YAML mapping whose `invariants:` list is read; every other
 * key (HITL's `rules`, `channels`, ...) is ignored, so Evals asserts the same file HITL enforces. Identical rules in
 * Python (`_invariants/load.py`).
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { formatIssue, SpecError, type SpecIssue, stableJson } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { locateIssues } from "../case/load.js";
import { isPlainObject, joinPath } from "../util.js";
import type { Invariant } from "./types.js";
import { invariantIssues, invariantListIssues, invariantWarnings, typeName } from "./validate.js";

/** An invalid invariants document. `issues` carry file, line and column. */
export class InvariantLoadError extends SpecError {}

export interface ParsedInvariants {
  invariants: Invariant[];
  /** `invariant.uncorrelated` and other load warnings, positioned in the file. */
  warnings: SpecIssue[];
}

/** Parse and validate a policy file's text. Throws `InvariantLoadError` with positioned issues. */
export function parseInvariantsFile(text: string, file: string): ParsedInvariants {
  const doc = loadYaml(text, { file });
  const v = doc.value;
  const issues: SpecIssue[] = [];
  if (!isPlainObject(v)) {
    issues.push({ path: "", code: "type", message: `expected a mapping with an invariants: list, got ${typeName(v)}` });
  } else if (!("invariants" in v)) {
    issues.push({ path: "invariants", code: "required", message: 'missing required key "invariants"' });
  } else issues.push(...invariantListIssues(v.invariants, "invariants"));
  if (issues.length) {
    throw new InvariantLoadError(locateIssues(doc, issues, file), { code: "evals.invariant_invalid", subject: file });
  }
  const invariants = (v as { invariants: Invariant[] }).invariants;
  return { invariants, warnings: locateIssues(doc, invariantWarnings(invariants, "invariants"), file) };
}

const warn = (warnings: readonly SpecIssue[]): void => {
  for (const w of warnings) process.emitWarning(formatIssue(w), { type: "ViewportEvalsWarning", code: w.code });
};

/**
 * Read the invariants of a policy file (`policies/booking.yaml`), the same document HITL enforces. Load warnings
 * (`invariant.uncorrelated`) go to `process.emitWarning`.
 */
export async function loadInvariants(path: string): Promise<Invariant[]> {
  const parsed = parseInvariantsFile(await readFile(path, "utf8"), path);
  warn(parsed.warnings);
  return parsed.invariants;
}

/** `loadInvariants`, synchronously (for module scope in test files). */
export function loadInvariantsSync(path: string): Invariant[] {
  const parsed = parseInvariantsFile(readFileSync(path, "utf8"), path);
  warn(parsed.warnings);
  return parsed.invariants;
}

/** One invariant or a list, validated. Throws `InvariantLoadError` (paths under `invariants`). */
export function invariantList(input: Invariant | readonly Invariant[]): Invariant[] {
  const list = Array.isArray(input) ? [...(input as readonly Invariant[])] : [input as Invariant];
  const issues = Array.isArray(input) ? invariantListIssues(list, "invariants") : invariantIssues(input, "invariants");
  if (issues.length) throw new InvariantLoadError(issues, { code: "evals.invariant_invalid", subject: "invariants" });
  return list;
}

// ---------------------------------------------------------------- case files

const isFileRef = (v: unknown): v is { file: string } =>
  isPlainObject(v) && Object.keys(v).length === 1 && typeof v.file === "string";

const key = (at: string, k: string): string =>
  joinPath(at, /^[A-Za-z_$][\w$]*$/.test(k) ? k : `[${JSON.stringify(k)}]`);

export interface ResolveResult {
  /** Issues positioned in the case file (no position yet) or already positioned in a policy file. */
  issues: SpecIssue[];
  /** Warnings with the same split. */
  warnings: SpecIssue[];
}

/** `invariant "x" is defined twice` for repeated names in a resolved list, reported at `at`. */
export function duplicateNames(list: readonly Invariant[], at: string): SpecIssue[] {
  const seen = new Set<string>();
  const out: SpecIssue[] = [];
  for (const inv of list) {
    if (seen.has(inv.name)) {
      out.push({ path: at, code: "duplicate_name", message: `invariant "${inv.name}" is defined twice` });
    } else seen.add(inv.name);
  }
  return out;
}

/** Union of two resolved lists: exact repeats collapse (a suite guard restated by a case), order kept. */
export function unionInvariants(a: readonly Invariant[], b: readonly Invariant[]): Invariant[] {
  const seen = new Set<string>();
  const out: Invariant[] = [];
  for (const inv of [...a, ...b]) {
    const k = stableJson(inv);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(inv);
    }
  }
  return out;
}

/**
 * Replace `{ file }` references in a validated Expect (and its `agents.within` blocks) with the file's invariants.
 * Paths are relative to `baseDir` (the case file's directory). Returns a new Expect; `out` collects issues and warnings.
 */
export function resolveExpectInvariants(
  expect: Record<string, unknown> | undefined,
  at: string,
  baseDir: string,
  out: ResolveResult,
): Record<string, unknown> | undefined {
  if (!isPlainObject(expect)) return expect;
  let next: Record<string, unknown> = expect;
  const raw = expect.invariants;
  if (raw !== undefined) {
    const where = key(at, "invariants");
    const items = isFileRef(raw) ? [raw] : (raw as unknown[]);
    const list: Invariant[] = [];
    let referenced = false;
    items.forEach((item, i) => {
      const itemAt = isFileRef(raw) ? where : `${where}[${i}]`;
      if (!isFileRef(item)) {
        list.push(item as Invariant);
        out.warnings.push(...invariantWarnings([item], where).map((w) => ({ ...w, path: itemAt })));
        return;
      }
      referenced = true;
      const path = join(baseDir, item.file);
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        out.issues.push({
          path: key(itemAt, "file"),
          code: "file_missing",
          message: `cannot read invariants file "${item.file}"`,
        });
        return;
      }
      try {
        const parsed = parseInvariantsFile(text, path);
        list.push(...parsed.invariants);
        out.warnings.push(...parsed.warnings);
      } catch (err) {
        if (!(err instanceof SpecError)) throw err;
        out.issues.push(...err.issues);
      }
    });
    if (referenced) out.issues.push(...duplicateNames(list, where));
    next = { ...next, invariants: list };
  }
  const agents = expect.agents;
  if (isPlainObject(agents) && isPlainObject(agents.within)) {
    const within: Record<string, unknown> = {};
    const base = key(key(at, "agents"), "within");
    for (const [name, sub] of Object.entries(agents.within)) {
      within[name] = resolveExpectInvariants(sub as Record<string, unknown>, key(base, name), baseDir, out);
    }
    next = { ...next, agents: { ...agents, within } };
  }
  return next;
}
