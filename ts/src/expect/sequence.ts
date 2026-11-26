/**
 * SequenceExpect: one vocabulary over a stream of names (tools, agents, skills, handoffs, approvals).
 */
import { type CompiledMatcher, compileMatcher, formatRange, inRange } from "@viewportai/core";
import type { SequenceExpect } from "../case/types.js";
import { msg, names, noun, type Stream, sequence } from "../messages.js";
import { type AssertionResult, result, round4, sortedEntries } from "./result.js";

/** An expected name is a glob (core's `glob` operator: `mcp__crm__*`) when it has `*`, `?`, `[` or `\`. */
export const GLOB_CHARS = /[*?[\\]/;
const globs = new Map<string, CompiledMatcher>();

/** `pattern` names `name`: equal, or a glob that matches it whole. */
export function nameMatches(pattern: string, name: string): boolean {
  if (!GLOB_CHARS.test(pattern)) return pattern === name;
  let m = globs.get(pattern);
  if (!m) {
    m = compileMatcher({ glob: pattern });
    if (globs.size > 1024) globs.clear();
    globs.set(pattern, m);
  }
  return m.match(name).passed;
}

/** Every expected name (or glob) pairs with its own actual name and none are left over (bipartite matching). */
function pairsUp(want: readonly string[], seq: readonly string[]): boolean {
  if (want.length !== seq.length) return false;
  const owner: Array<number | undefined> = new Array(seq.length).fill(undefined);
  const assign = (i: number, seen: Set<number>): boolean => {
    for (const [j, n] of seq.entries()) {
      if (seen.has(j) || !nameMatches(want[i] as string, n)) continue;
      seen.add(j);
      const prev = owner[j];
      if (prev === undefined || assign(prev, seen)) {
        owner[j] = i;
        return true;
      }
    }
    return false;
  };
  return want.every((_, i) => assign(i, new Set()));
}

/** Longest common subsequence length. */
function lcs(a: readonly string[], b: readonly string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] as number;
      row[j] = nameMatches(a[i - 1] as string, b[j - 1] as string)
        ? prev + 1
        : Math.max(row[j] as number, row[j - 1] as number);
      prev = tmp;
    }
  }
  return row[b.length] as number;
}

/** Evaluate a SequenceExpect over `seq`. Keys are checked in schema order, regardless of authoring order. */
export function assertSequence(group: Stream, spec: SequenceExpect, seq: readonly string[]): AssertionResult[] {
  const out: AssertionResult[] = [];
  const name = (k: string) => `${group}.${k}`;
  const actual = [...seq];

  if (spec.called) {
    const missing = spec.called.filter((n) => !seq.some((s) => nameMatches(n, s)));
    out.push(
      missing.length
        ? result(
            name("called"),
            false,
            msg("seq.called.fail", { names: names(missing), sequence: sequence(seq) }),
            spec.called,
            actual,
          )
        : result(name("called"), true, msg("seq.called.pass", { names: names(spec.called) }), spec.called, actual),
    );
  }
  if (spec.not_called) {
    const hit = spec.not_called.filter((n) => seq.some((s) => nameMatches(n, s)));
    out.push(
      hit.length
        ? result(
            name("not_called"),
            false,
            msg("seq.not_called.fail", { names: names(hit), sequence: sequence(seq) }),
            spec.not_called,
            actual,
          )
        : result(
            name("not_called"),
            true,
            msg("seq.not_called.pass", { names: names(spec.not_called) }),
            spec.not_called,
            actual,
          ),
    );
  }
  if (spec.in_order) {
    let i = 0;
    for (const s of seq) if (i < spec.in_order.length && nameMatches(spec.in_order[i] as string, s)) i++;
    const score = spec.in_order.length ? round4(lcs(spec.in_order, seq) / spec.in_order.length) : 1;
    out.push(
      i === spec.in_order.length
        ? result(
            name("in_order"),
            true,
            msg("seq.in_order.pass", { names: names(spec.in_order) }),
            spec.in_order,
            actual,
            score,
          )
        : result(
            name("in_order"),
            false,
            msg("seq.in_order.fail", { names: names(spec.in_order), n: i, sequence: sequence(seq) }),
            spec.in_order,
            actual,
            score,
          ),
    );
  }
  if (spec.exactly !== undefined) {
    if (spec.exactly === null) {
      out.push(result(name("exactly"), false, msg("seq.placeholder"), null, actual));
    } else {
      const want = spec.exactly;
      const same = want.length === seq.length && want.every((n, i) => nameMatches(n, seq[i] as string));
      const total = want.length + seq.length;
      const score = total === 0 ? 1 : round4((2 * lcs(want, seq)) / total);
      out.push(
        same
          ? result(name("exactly"), true, msg("seq.exactly.pass", { sequence: sequence(seq) }), want, actual, score)
          : result(
              name("exactly"),
              false,
              msg("seq.exactly.fail", { expected: sequence(want), sequence: sequence(seq) }),
              want,
              actual,
              score,
            ),
      );
    }
  }
  if (spec.unordered) {
    const same = pairsUp(spec.unordered, seq);
    out.push(
      same
        ? result(
            name("unordered"),
            true,
            msg("seq.unordered.pass", { names: names(spec.unordered) }),
            spec.unordered,
            actual,
          )
        : result(
            name("unordered"),
            false,
            msg("seq.unordered.fail", { names: names(spec.unordered), sequence: sequence(seq) }),
            spec.unordered,
            actual,
          ),
    );
  }
  if (spec.only) {
    const only = spec.only;
    const extra = [...new Set(seq.filter((n) => !only.some((o) => nameMatches(o, n))))];
    out.push(
      extra.length
        ? result(name("only"), false, msg("seq.only.fail", { names: names(extra) }), spec.only, actual)
        : result(name("only"), true, msg("seq.only.pass", { names: names(spec.only) }), spec.only, actual),
    );
  }
  for (const [k, pick] of [
    ["first", seq[0]],
    ["last", seq[seq.length - 1]],
  ] as const) {
    const want = spec[k];
    if (want === undefined) continue;
    out.push(
      pick !== undefined && nameMatches(want, pick)
        ? result(name(k), true, msg(`seq.${k}.pass`, { name: want }), want, pick)
        : result(name(k), false, msg(`seq.${k}.fail`, { name: want, actual: pick ?? "(none)" }), want, pick ?? null),
    );
  }
  if (spec.count !== undefined) {
    const n = seq.length;
    out.push(
      inRange(n, spec.count)
        ? result(name("count"), true, msg("seq.count.pass", { n, noun: noun(group) }), spec.count, n)
        : result(
            name("count"),
            false,
            msg("seq.count.fail", { range: formatRange(spec.count), noun: noun(group), n }),
            spec.count,
            n,
          ),
    );
  }
  if (spec.counts) {
    for (const [n, range] of sortedEntries(spec.counts)) {
      const c = seq.filter((s) => nameMatches(n, s)).length;
      out.push(
        inRange(c, range)
          ? result(`${group}.counts.${n}`, true, msg("seq.counts.pass", { name: n, n: c }), range, c)
          : result(
              `${group}.counts.${n}`,
              false,
              msg("seq.counts.fail", { name: n, range: formatRange(range), n: c }),
              range,
              c,
            ),
      );
    }
  }
  return out;
}
