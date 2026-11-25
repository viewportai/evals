/**
 * `expect.world.<name>`: end-state assertions. The end state is rebuilt from the trajectory (the declared initial
 * state plus every recorded `world_change` of that world, in order), so a stored run rescores exactly like a live
 * one and both languages give byte-identical results. Worlds are evaluated in code point order of their names; per
 * world: fault, then state, changed, only_changed, not_changed.
 */
import { compareCodePoints, type Matcher, type MatchFailure, type Trajectory } from "@viewportai/core";
import type { WorldExpect } from "../case/types.js";
import { type AssertionResult, result } from "../expect/result.js";
import { errorText, failures, msg, names } from "../messages.js";
import { applyChanges, diffState, type WorldChange } from "./diff.js";
import {
  compareSegments,
  formatWorldPath,
  isUnder,
  overlaps,
  type PatternSegment,
  parseWorldPath,
  type Segment,
} from "./paths.js";

export type { WorldExpect };

export type MatchFn = (spec: Matcher, value: unknown, at: string) => Promise<MatchFailure[]>;

type Doc = Record<string, unknown>;

function patterns(list: readonly string[], concrete: boolean): PatternSegment[][] {
  return list.map((p) => {
    const r = parseWorldPath(p, concrete);
    if (!r.ok) throw new Error(`invalid world path ${JSON.stringify(p)}: ${r.message}`);
    return r.segments;
  });
}

const sortUnique = (xs: Segment[][]): Segment[][] => {
  const sorted = [...xs].sort(compareSegments);
  return sorted.filter((x, i) => i === 0 || compareSegments(sorted[i - 1] as Segment[], x) !== 0);
};

/** The end state of world `name`: its initial state with each recorded change applied, in trajectory order. */
export function rebuildState(
  initial: unknown,
  name: string,
  t: Trajectory,
): { ok: true; state: unknown } | { ok: false; path: string } {
  let state = initial;
  for (const e of t.events as unknown as Doc[]) {
    if (e.type !== "world_change" || e.world !== name || !Array.isArray(e.changes)) continue;
    const r = applyChanges(state, e.changes as WorldChange[]);
    if (!r.ok) return r;
    state = r.state;
  }
  return { ok: true, state };
}

/** Results for every declared world (faults) and every `expect.world` entry. */
export async function assertWorlds(
  spec: Readonly<Record<string, WorldExpect>> | undefined,
  t: Trajectory,
  initials: Readonly<Record<string, unknown>>,
  match: MatchFn,
): Promise<AssertionResult[]> {
  const out: AssertionResult[] = [];
  const all = [...new Set([...Object.keys(initials), ...Object.keys(spec ?? {})])].sort(compareCodePoints);
  for (const name of all) {
    const prefix = `world.${name}`;
    if (!Object.hasOwn(initials, name)) {
      out.push(result(prefix, false, msg("world.undeclared", { name })));
      continue;
    }
    const faults = (t.events as unknown as Doc[]).filter((e) => e.type === "world_fault" && e.world === name);
    if (faults.length > 0) {
      const list = faults.map(
        (f) => `${String(f.tool_name)} raised ${errorText(f.error as { type: string; message: string })}`,
      );
      out.push(result(`${prefix}.fault`, false, msg("world.fault", { faults: list.join("; ") })));
    }
    const w = spec?.[name];
    if (w === undefined) continue;
    const initial = initials[name];
    const rebuilt = rebuildState(initial, name, t);
    if (!rebuilt.ok) {
      out.push(result(prefix, false, msg("world.mismatch", { path: rebuilt.path })));
      continue;
    }
    const end = rebuilt.state;
    const changes = diffState(initial, end);
    const actual = changes.map((c) => c.path);
    const actualSegs = changes.map((c) => patterns([c.path], true)[0] as Segment[]);

    if (w.state !== undefined) {
      const f = await match(w.state, end, `${prefix}.state`);
      out.push(
        f.length
          ? result(`${prefix}.state`, false, msg("world.state.fail", { failures: failures("state", f) }))
          : result(`${prefix}.state`, true, msg("world.state.pass")),
      );
    }
    if (w.changed !== undefined) {
      const expected = sortUnique(patterns(w.changed, true) as Segment[][]).map(formatWorldPath);
      const same = expected.length === actual.length && expected.every((p, i) => p === actual[i]);
      out.push(
        same
          ? result(`${prefix}.changed`, true, msg("world.changed.pass", { paths: names(actual) }), expected, actual)
          : result(
              `${prefix}.changed`,
              false,
              msg("world.changed.fail", { paths: names(actual), expected: names(expected) }),
              expected,
              actual,
            ),
      );
    }
    if (w.only_changed !== undefined) {
      const allowed = patterns(w.only_changed, false);
      const shown = allowed.map(formatWorldPath);
      const outside = actual.filter((_, i) => !allowed.some((p) => isUnder(actualSegs[i] as Segment[], p)));
      out.push(
        outside.length
          ? result(
              `${prefix}.only_changed`,
              false,
              msg("world.only_changed.fail", { paths: names(outside), allowed: names(shown) }),
              shown,
              outside,
            )
          : result(
              `${prefix}.only_changed`,
              true,
              msg("world.only_changed.pass", { paths: names(shown) }),
              shown,
              actual,
            ),
      );
    }
    if (w.not_changed !== undefined) {
      const guarded = patterns(w.not_changed, false);
      const shown = guarded.map(formatWorldPath);
      const hit = actual.filter((_, i) => guarded.some((p) => overlaps(actualSegs[i] as Segment[], p)));
      const which = shown.filter((_, j) => actualSegs.some((s) => overlaps(s, guarded[j] as PatternSegment[])));
      out.push(
        hit.length
          ? result(
              `${prefix}.not_changed`,
              false,
              msg("world.not_changed.fail", { paths: names(hit), guarded: names(which) }),
              shown,
              hit,
            )
          : result(`${prefix}.not_changed`, true, msg("world.not_changed.pass", { paths: names(shown) }), shown, []),
      );
    }
  }
  return out;
}
