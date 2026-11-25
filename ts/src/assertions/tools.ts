import { inRange, match, showRange } from "../matchers.js";
import type { ToolCallMatcher, ToolsExpect } from "../schema.js";
import { toolCalls, type ToolCallEvent, type Trajectory } from "../trajectory.js";
import { bad, ok, type AssertionResult, type EvalContext } from "./types.js";

const list = (names: string[]) => (names.length ? names.join(", ") : "(none)");

function isSubsequence(needle: string[], hay: string[]): { ok: boolean; matched: number } {
  let i = 0;
  for (const h of hay) if (i < needle.length && h === needle[i]) i++;
  return { ok: i === needle.length, matched: i };
}

export function normalizeToolsExpect(t: string[] | ToolsExpect): ToolsExpect {
  return Array.isArray(t) ? { called: t } : t;
}

export async function assertTools(spec: ToolsExpect, traj: Trajectory, ctx: EvalContext): Promise<AssertionResult[]> {
  const calls = toolCalls(traj);
  const seq = calls.map((c) => c.name);
  const seqText = list(seq);
  const out: AssertionResult[] = [];

  if (spec.called) {
    const missing = spec.called.filter((n) => !seq.includes(n));
    out.push(
      missing.length
        ? bad("tools.called", `missing ${list(missing)}; called ${seqText}`)
        : ok("tools.called", `called ${list(spec.called)}`),
    );
  }
  if (spec.in_order) {
    const r = isSubsequence(spec.in_order, seq);
    out.push(
      r.ok
        ? ok("tools.in_order", `found ${list(spec.in_order)} in order`)
        : bad("tools.in_order", `expected ${list(spec.in_order)} in order; matched first ${r.matched}; sequence was ${seqText}`),
    );
  }
  if (spec.exactly) {
    const same = spec.exactly.length === seq.length && spec.exactly.every((n, i) => n === seq[i]);
    out.push(
      same
        ? ok("tools.exactly", `sequence is ${seqText}`)
        : bad("tools.exactly", `expected exactly ${list(spec.exactly)}; got ${seqText}`),
    );
  }
  if (spec.not_called) {
    const hit = spec.not_called.filter((n) => seq.includes(n));
    out.push(
      hit.length
        ? bad("tools.not_called", `forbidden tool called: ${list(hit)}`)
        : ok("tools.not_called", `did not call ${list(spec.not_called)}`),
    );
  }
  if (spec.only) {
    const allowed = new Set(spec.only);
    const extra = [...new Set(seq.filter((n) => !allowed.has(n)))];
    out.push(
      extra.length
        ? bad("tools.only", `called tools outside the allow-list: ${list(extra)}`)
        : ok("tools.only", "all calls within the allow-list"),
    );
  }
  if (spec.first !== undefined) {
    out.push(
      seq[0] === spec.first
        ? ok("tools.first", `first call was ${spec.first}`)
        : bad("tools.first", `expected first call ${spec.first}; got ${seq[0] ?? "(none)"}`),
    );
  }
  if (spec.last !== undefined) {
    const last = seq[seq.length - 1];
    out.push(
      last === spec.last
        ? ok("tools.last", `last call was ${spec.last}`)
        : bad("tools.last", `expected last call ${spec.last}; got ${last ?? "(none)"}`),
    );
  }
  if (spec.count !== undefined) {
    out.push(
      inRange(seq.length, spec.count)
        ? ok("tools.count", `${seq.length} tool calls`)
        : bad("tools.count", `expected ${showRange(spec.count)} tool calls; got ${seq.length}`),
    );
  }
  if (spec.counts) {
    for (const [name, range] of Object.entries(spec.counts)) {
      const n = seq.filter((s) => s === name).length;
      out.push(
        inRange(n, range)
          ? ok(`tools.counts.${name}`, `${name} called ${n}x`)
          : bad(`tools.counts.${name}`, `expected ${name} ${showRange(range)} times; got ${n}`),
      );
    }
  }
  if (spec.order) {
    for (const { before, after } of spec.order) {
      const name = `tools.order(${before}<${after})`;
      const ib = seq.indexOf(before);
      const ia = seq.indexOf(after);
      if (ib < 0 || ia < 0) {
        out.push(bad(name, `both tools must be called; missing ${list([ib < 0 ? before : "", ia < 0 ? after : ""].filter(Boolean))}`));
      } else {
        out.push(
          ib < ia
            ? ok(name, `${before} (#${ib + 1}) before ${after} (#${ia + 1})`)
            : bad(name, `expected ${before} before ${after}; sequence was ${seqText}`),
        );
      }
    }
  }
  if (spec.calls) {
    for (const [i, m] of spec.calls.entries()) out.push(await assertCall(m, i, calls, ctx));
  }
  if (spec.no_errors) {
    const failed = calls.filter((c) => c.error !== undefined && c.error !== null);
    out.push(
      failed.length
        ? bad("tools.no_errors", `tool errors: ${failed.map((c) => `${c.name}: ${c.error}`).join("; ")}`)
        : ok("tools.no_errors", "no tool errors"),
    );
  }
  return out;
}

async function callFailures(m: ToolCallMatcher, c: ToolCallEvent, ctx: EvalContext): Promise<string[]> {
  const f: string[] = [];
  if (m.args !== undefined) f.push(...(await match(m.args, c.args, ctx.match, "args")));
  if (m.result !== undefined) f.push(...(await match(m.result, c.result, ctx.match, "result")));
  if (m.error !== undefined) {
    const errored = c.error !== undefined && c.error !== null;
    if (m.error === false && errored) f.push(`error: expected success, got ${JSON.stringify(c.error)}`);
    else if (m.error === true && !errored) f.push("error: expected the call to fail");
    else if (typeof m.error !== "boolean") {
      if (!errored) f.push("error: expected the call to fail");
      else f.push(...(await match(m.error, c.error, ctx.match, "error")));
    }
  }
  return f;
}

async function assertCall(m: ToolCallMatcher, idx: number, all: ToolCallEvent[], ctx: EvalContext): Promise<AssertionResult> {
  const name = `tools.calls[${idx}](${m.name})`;
  let candidates = all.filter((c) => c.name === m.name);
  if (candidates.length === 0 && !(m.count !== undefined && inRange(0, m.count))) {
    return bad(name, `no call to ${m.name}`);
  }
  if (m.nth !== undefined) {
    const c = candidates[m.nth - 1];
    if (!c) return bad(name, `expected at least ${m.nth} calls to ${m.name}; got ${candidates.length}`);
    candidates = [c];
  } else if (m.match === "first") candidates = candidates.slice(0, 1);
  else if (m.match === "last") candidates = candidates.slice(-1);

  const results = await Promise.all(candidates.map((c) => callFailures(m, c, ctx)));
  const passing = results.filter((r) => r.length === 0).length;

  if (m.count !== undefined) {
    return inRange(passing, m.count)
      ? ok(name, `${passing} matching calls`)
      : bad(name, `expected ${showRange(m.count)} matching calls to ${m.name}; got ${passing}`);
  }
  if (m.match === "all") {
    const firstBad = results.findIndex((r) => r.length > 0);
    return firstBad < 0
      ? ok(name, `all ${candidates.length} calls matched`)
      : bad(name, `call #${firstBad + 1} of ${candidates.length}: ${results[firstBad]!.join("; ")}`);
  }
  if (passing > 0) return ok(name, `matched ${passing} of ${candidates.length} calls`);
  // Report the closest candidate to keep the message useful.
  const closest = results.reduce((best, r) => (r.length < best.length ? r : best), results[0]!);
  const label = candidates.length === 1 ? "" : ` (closest of ${candidates.length} calls)`;
  return bad(name, `${closest.join("; ")}${label}`);
}
