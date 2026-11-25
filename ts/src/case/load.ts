/**
 * Load case files: YAML 1.2 through core's loader (positions, duplicate-key and merge-key errors), strict
 * validation, ids filled from the file stem, suite defaults merged. Identical rules in Python.
 */

import { dirname } from "node:path";
import { type PathSegment, SpecError, type SpecIssue } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { ViewportEvalsError } from "../errors.js";
import { duplicateNames, type ResolveResult, resolveExpectInvariants, unionInvariants } from "../invariants/load.js";
import type { Invariant } from "../invariants/types.js";
import type { Case, CaseDefaults, Expect, SequenceExpect, WorldExpect } from "./types.js";
import { caseFileIssues } from "./validate.js";

export interface LoadedCase {
  case: Case;
  /** Path of the YAML file as given (relative to the working directory when loaded through a glob). */
  file: string;
  /** Index of the case inside a suite file, or 0. */
  index: number;
  /** Load warnings (`invariant.uncorrelated`), positioned. Present only when there are some. */
  warnings?: SpecIssue[];
}

/** Thrown for invalid case files. `issues` carry file, line and column. */
export class CaseLoadError extends SpecError {}

/** `refund-happy-path.yaml` -> `refund-happy-path`. */
export const fileStem = (file: string): string => {
  const base = file.split(/[\\/]/).pop() ?? file;
  return base.replace(/\.(ya?ml)$/i, "");
};

/** `expect.tools.calls[0]["odd key"]` -> ["expect", "tools", "calls", 0, "odd key"]. */
export function pathSegments(path: string): PathSegment[] {
  const out: PathSegment[] = [];
  const re = /([A-Za-z_$][\w$]*)|\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]/g;
  for (let m = re.exec(path); m; m = re.exec(path)) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(Number(m[2]));
    else if (m[3] !== undefined) out.push(JSON.parse(m[3]) as string);
  }
  return out;
}

const SEQUENCE_GROUPS = ["tools", "approvals", "gated", "skills", "agents", "handoffs"] as const;
const NEGATIVE_KEYS = ["not_called"] as const;

const asObject = (v: unknown): Record<string, unknown> =>
  Array.isArray(v) ? { called: v } : ((v ?? {}) as Record<string, unknown>);

/** Merge suite-level expectations under a case's own. See DESIGN 4.1. */
export function mergeExpect(base: Expect | undefined, own: Expect | undefined): Expect | undefined {
  if (!base) return own;
  if (!own) return base;
  const out: Record<string, unknown> = { ...base, ...own };
  for (const g of SEQUENCE_GROUPS) {
    if (base[g] === undefined || own[g] === undefined) continue;
    const b = asObject(base[g]);
    const o = asObject(own[g]);
    const merged: Record<string, unknown> = { ...b, ...o };
    for (const k of NEGATIVE_KEYS) {
      if (Array.isArray(b[k]) && Array.isArray(o[k]))
        merged[k] = [...new Set([...(b[k] as string[]), ...(o[k] as string[])])];
    }
    out[g] = merged as SequenceExpect;
  }
  if (base.budget && own.budget) out.budget = { ...base.budget, ...own.budget };
  if (base.use && own.use) out.use = [...base.use, ...own.use];
  if (base.events && own.events) out.events = [...base.events, ...own.events];
  if (base.world && own.world) out.world = mergeWorldExpect(base.world, own.world);
  // Invariants union (like not_called), so a suite guard can never be silently dropped. Lists are resolved by then.
  if (Array.isArray(base.invariants) && Array.isArray(own.invariants))
    out.invariants = unionInvariants(base.invariants as Invariant[], own.invariants as Invariant[]);
  return out as Expect;
}

/** Per world: the case's keys replace the suite's, except `not_changed`, which unions (like `not_called`). */
function mergeWorldExpect(
  base: Record<string, WorldExpect>,
  own: Record<string, WorldExpect>,
): Record<string, WorldExpect> {
  const out: Record<string, WorldExpect> = { ...base };
  for (const [name, o] of Object.entries(own)) {
    const b = base[name];
    if (b === undefined) {
      out[name] = o;
      continue;
    }
    const m: WorldExpect = { ...b, ...o };
    if (b.not_changed && o.not_changed) m.not_changed = [...new Set([...b.not_changed, ...o.not_changed])];
    out[name] = m;
  }
  return out;
}

export function applyDefaults(c: Case, d: CaseDefaults | undefined): Case {
  if (!d) return c;
  const { expect: dExpect, tags: dTags, world: dWorld, ...rest } = d;
  const merged: Case = { ...rest, ...c };
  // A case's world of the same name replaces the suite's; the others are inherited.
  if (dWorld !== undefined || c.world !== undefined) merged.world = { ...dWorld, ...c.world };
  const expect = mergeExpect(dExpect, c.expect);
  if (expect !== undefined) merged.expect = expect;
  const tags = [...new Set([...(dTags ?? []), ...(c.tags ?? [])])];
  if (tags.length) merged.tags = tags;
  // A case's own threshold replaces the suite's, whichever form either uses.
  if (c.pass_threshold !== undefined) delete merged.min_passes;
  if (c.min_passes !== undefined) delete merged.pass_threshold;
  return merged;
}

/** Issues in reading order: by line, then column; issues without a position keep their order, last. Stable. */
export function sortByPosition(issues: SpecIssue[]): SpecIssue[] {
  const pos = (i: SpecIssue): [number, number] =>
    i.line === undefined ? [Infinity, Infinity] : [i.line, i.column ?? 0];
  return issues
    .map((i, n) => [i, n] as const)
    .sort(([a, n], [b, m]) => {
      const [al, ac] = pos(a);
      const [bl, bc] = pos(b);
      return al - bl || ac - bc || n - m;
    })
    .map(([i]) => i);
}

type YamlDoc = ReturnType<typeof loadYaml>;

/** Attach file, line and column to issues whose paths point into `doc`, sorted by position. */
export function locateIssues(doc: YamlDoc, issues: readonly SpecIssue[], file: string): SpecIssue[] {
  return sortByPosition(
    issues.map((i) => {
      const segs = pathSegments(i.path);
      // A missing key is reported at its parent object; an unknown key at the key itself.
      const at =
        i.code === "required"
          ? doc.locate(segs.slice(0, -1))
          : doc.locate(segs, i.code === "unknown_key" ? "key" : "value");
      return at ? { ...i, file, line: at.line, column: at.column } : { ...i, file };
    }),
  );
}

/** Parse and validate one case file's text. Throws CaseLoadError with positioned issues. */
export function parseCaseFile(text: string, file: string): LoadedCase[] {
  const doc = loadYaml(text, { file });
  const value = doc.value as Record<string, unknown> | null;
  const positioned = (issues: SpecIssue[]): SpecIssue[] => locateIssues(doc, issues, file);

  const issues = caseFileIssues(value);
  if (issues.length) throw new CaseLoadError(positioned(issues), { code: "evals.case_invalid", subject: file });

  // `{ file }` references become the file's invariants; issues and warnings from policy files keep their own
  // file and position, the rest point into this case file.
  const resolved: ResolveResult = { issues: [], warnings: [] };
  const own = (xs: readonly SpecIssue[]): SpecIssue[] => [
    ...positioned(xs.filter((i) => i.file === undefined)),
    ...xs.filter((i) => i.file !== undefined),
  ];
  const resolve = <C extends { expect?: Expect }>(c: C, at: string): C & { warnings: SpecIssue[] } => {
    const before = resolved.warnings.length;
    const expect = resolveExpectInvariants(
      c.expect as Record<string, unknown> | undefined,
      at,
      dirname(file),
      resolved,
    );
    const warnings = resolved.warnings.slice(before);
    return { ...(expect === undefined ? c : { ...c, expect: expect as Expect }), warnings };
  };

  if (value && Array.isArray(value.cases)) {
    const { warnings: defaultWarnings, ...defaults } = resolve(
      (value.defaults ?? {}) as CaseDefaults,
      "defaults.expect",
    ) as CaseDefaults & { warnings: SpecIssue[] };
    const cases = (value.cases as Case[]).map((c, i) => resolve(c, `cases[${i}].expect`));
    if (resolved.issues.length) {
      throw new CaseLoadError(own(resolved.issues), { code: "evals.case_invalid", subject: file });
    }
    const seen = new Map<string, number>();
    const dup: SpecIssue[] = [];
    const merged = cases.map(({ warnings: _w, ...c }, i) => {
      const prev = seen.get(c.id);
      if (prev !== undefined)
        dup.push({
          path: `cases[${i}].id`,
          code: "duplicate_id",
          message: `duplicate case id "${c.id}" (also cases[${prev}])`,
        });
      else seen.set(c.id, i);
      const m = applyDefaults(c, value.defaults === undefined ? undefined : defaults);
      // Suite invariants union with the case's: the same name with different rules is ambiguous.
      if (c.expect?.invariants !== undefined && m.expect?.invariants !== undefined) {
        dup.push(...duplicateNames(m.expect.invariants as Invariant[], `cases[${i}].expect.invariants`));
      }
      return m;
    });
    if (dup.length) throw new CaseLoadError(positioned(dup), { code: "evals.case_invalid", subject: file });
    return merged.map((c, index) => {
      const warnings = own([...(index === 0 ? defaultWarnings : []), ...(cases[index]?.warnings ?? [])]);
      return warnings.length ? { case: c, file, index, warnings } : { case: c, file, index };
    });
  }
  const { warnings, ...single } = resolve(value as unknown as Case, "expect") as Case & { warnings: SpecIssue[] };
  if (resolved.issues.length)
    throw new CaseLoadError(own(resolved.issues), { code: "evals.case_invalid", subject: file });
  const c = single.id === undefined ? { ...single, id: fileStem(file) } : single;
  const w = own(warnings);
  return [w.length ? { case: c, file, index: 0, warnings: w } : { case: c, file, index: 0 }];
}

/** Ids must be unique across every file in one invocation. */
export function checkUniqueIds(loaded: readonly LoadedCase[]): void {
  const seen = new Map<string, string>();
  const issues: SpecIssue[] = [];
  for (const l of loaded) {
    const prev = seen.get(l.case.id);
    if (prev !== undefined) {
      issues.push({
        path: "id",
        code: "duplicate_id",
        message: `duplicate case id "${l.case.id}" (also in ${prev})`,
        file: l.file,
      });
    } else seen.set(l.case.id, l.file);
  }
  if (issues.length) throw new CaseLoadError(issues, { code: "evals.case_invalid", subject: "cases" });
}

export { ViewportEvalsError };
