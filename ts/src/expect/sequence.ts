/**
 * SequenceExpect: one vocabulary over a stream of names (tools, agents, skills, handoffs, approvals).
 */
import { compareCodePoints, formatRange, inRange } from "@viewportai/core";
import type { SequenceExpect } from "../case/types.js";
import { msg, names, noun, type Stream, sequence } from "../messages.js";
import { type AssertionResult, result, round4, sortedEntries } from "./result.js";

/** Longest common subsequence length. */
function lcs(a: readonly string[], b: readonly string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] as number;
      row[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(row[j] as number, row[j - 1] as number);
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
    const missing = spec.called.filter((n) => !seq.includes(n));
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
    const hit = spec.not_called.filter((n) => seq.includes(n));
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
    for (const s of seq) if (i < spec.in_order.length && s === spec.in_order[i]) i++;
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
      const same = want.length === seq.length && want.every((n, i) => n === seq[i]);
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
    const a = [...spec.unordered].sort(compareCodePoints);
    const b = [...seq].sort(compareCodePoints);
    const same = a.length === b.length && a.every((n, i) => n === b[i]);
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
    const allowed = new Set(spec.only);
    const extra = [...new Set(seq.filter((n) => !allowed.has(n)))];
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
      pick === want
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
      const c = seq.filter((s) => s === n).length;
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
