/**
 * The per-case documents of the results directory, as pure functions of a verdict and a trajectory. Python builds
 * the same documents; `verdict.json`, `attempt-<n>.world.json` and `attempt-<n>.invariants.json` are byte-identical
 * across the two languages for the same run (DESIGN 20.10 item 9), which is why:
 * - `verdict.json` carries no timing (`duration_ms` and `stats.latency_ms` live in the indexes and the trajectory);
 * - events are referenced by their index in the attempt trajectory, never by id (ids are random per run);
 * - every document is core `stableJson` with a 2-space indent and a trailing newline.
 */
import { relative, resolve, sep } from "node:path";
import { stableJson, type Trajectory } from "@viewportai/core";
import { assertInvariants, findViolations } from "../../invariants/evaluate.js";
import type { Invariant } from "../../invariants/types.js";
import type { Verdict } from "../../run/runner.js";
import { isPlainObject } from "../../util.js";
import { RESULTS_SCHEMAS } from "./layout.js";

export type Doc = Record<string, unknown>;

/** The exact bytes of a JSON document in the results directory. */
export const documentText = (doc: unknown): string => `${stableJson(doc, { indent: 2 })}\n`;

/**
 * A case file as the results show it: relative to `cwd` (case files are loaded relative to the process working
 * directory, which a host may not share), `/` separators.
 */
export function displayPath(file: string, cwd?: string): string {
  const rel = cwd === undefined ? file : relative(cwd, resolve(file)) || file;
  return sep === "\\" ? rel.replaceAll("\\", "/") : rel;
}

/** `verdict.json`: the verdict without trajectories and timing. */
export function verdictDocument(v: Verdict, cwd?: string): Doc {
  const { $schema: _schema, duration_ms: _duration, runs, ...rest } = v;
  const doc: Doc = {
    $schema: RESULTS_SCHEMAS.verdict,
    ...rest,
    runs: runs.map(({ trajectory: _t, stats, ...run }) => {
      const { latency_ms: _latency, ...timeless } = stats;
      return { ...run, stats: timeless };
    }),
  };
  if (v.file !== undefined) doc.file = displayPath(v.file, cwd);
  return doc;
}

/** The first line of `attempt-<n>.trajectory.jsonl`: the trajectory without its events. */
export function trajectoryHeader(t: Trajectory): Doc {
  const { events: _events, ...header } = t as unknown as Doc;
  return header;
}

/** `attempt-<n>.trajectory.jsonl`: the header line, then one event per line. */
export function trajectoryText(t: Trajectory): string {
  return [trajectoryHeader(t), ...t.events].map((x) => `${stableJson(x)}\n`).join("");
}

const events = (t: Trajectory): Doc[] => t.events as unknown as Doc[];

/** Index of each event id (the first occurrence; recorded trajectories are deduplicated by id). */
function indexById(list: readonly Doc[]): Map<string, number> {
  const out = new Map<string, number>();
  list.forEach((e, i) => {
    if (typeof e.id === "string" && !out.has(e.id)) out.set(e.id, i);
  });
  return out;
}

function toolCallOf(e: Doc, list: readonly Doc[], ids: Map<string, number>): number | undefined {
  if (typeof e.parent_id !== "string") return undefined;
  const i = ids.get(e.parent_id);
  return i !== undefined && list[i]?.type === "tool_call" ? i : undefined;
}

/** A declared world's whole state before and after one attempt (`final` is null when the changes do not apply). */
export interface WorldStates {
  initial: unknown;
  final: unknown;
}

/**
 * `attempt-<n>.world.json` (`evals/world/v1`): every `world_change` and `world_fault` of the attempt, per world,
 * plus `before` / `after` for the worlds the case declares. Undefined when there is no world.
 */
export function worldDocument(t: Trajectory, states: Readonly<Record<string, WorldStates>> = {}): Doc | undefined {
  const list = events(t);
  const ids = indexById(list);
  const worlds: Record<string, { changes: Doc[]; faults?: Doc[] }> = {};
  list.forEach((e, i) => {
    if ((e.type !== "world_change" && e.type !== "world_fault") || typeof e.world !== "string") return;
    const w = (worlds[e.world] ??= { changes: [] });
    const call = toolCallOf(e, list, ids);
    const link = call === undefined ? {} : { tool_call: call };
    if (e.type === "world_fault") {
      const fault: Doc = { event: i, tool_name: typeof e.tool_name === "string" ? e.tool_name : "", ...link };
      if (isPlainObject(e.error)) fault.error = { type: String(e.error.type), message: String(e.error.message) };
      else fault.error = { type: "Error", message: "" };
      (w.faults ??= []).push(fault);
      return;
    }
    if (!Array.isArray(e.changes)) return;
    for (const c of e.changes) {
      if (!isPlainObject(c) || typeof c.op !== "string" || typeof c.path !== "string") continue;
      const change: Doc = { op: c.op, path: c.path, event: i, ...link };
      if (Object.hasOwn(c, "before")) change.before = c.before;
      if (Object.hasOwn(c, "after")) change.after = c.after;
      w.changes.push(change);
    }
  });
  for (const [name, st] of Object.entries(states)) {
    const w: Doc = (worlds[name] ??= { changes: [] });
    w.before = st.initial;
    if (st.final !== null && st.final !== undefined) w.after = st.final;
  }
  return Object.keys(worlds).length ? { $schema: RESULTS_SCHEMAS.world, worlds } : undefined;
}

/** The case's invariants after loading (`{ file }` references resolved), or undefined. */
export function caseInvariants(c: { expect?: { invariants?: unknown } }): Invariant[] | undefined {
  const list = c.expect?.invariants;
  return Array.isArray(list) && list.length > 0 && list.every((x) => isPlainObject(x) && typeof x.name === "string")
    ? (list as Invariant[])
    : undefined;
}

/** `attempt-<n>.invariants.json` (`evals/invariants/v1`): every invariant, in declaration order. */
export function invariantsDocument(invariants: readonly Invariant[], t: Trajectory): Doc {
  const list = events(t);
  const assertions = assertInvariants(invariants, t);
  const violations = findViolations(invariants, t);
  return {
    $schema: RESULTS_SCHEMAS.invariants,
    results: invariants.map((inv, i) => ({
      name: inv.name,
      passed: assertions[i]?.passed ?? false,
      message: assertions[i]?.message ?? "",
      violations: violations
        .filter((v) => v.invariant === inv.name)
        .map((v) => {
          const out: Doc = { event: v.index, message: v.message };
          const e = list[v.index];
          if (Number.isInteger(e?.turn)) out.turn = e?.turn;
          if (Number.isInteger(e?.step)) out.step = e?.step;
          return out;
        }),
    })),
  };
}
