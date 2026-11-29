/**
 * Invariants over a finished trajectory: a pure function of (invariants, trajectory), byte-identical in Python
 * (`_invariants/evaluate.py`). Semantics are `invariant/v1`, shared with Viewport HITL, so the
 * first violation Evals reports is exactly the event where HITL, replaying the trajectory, would refuse.
 *
 * - Guarded events: every event the `each` selector does not rule out (a matcher that cannot decide, `unknown`,
 *   counts as selected: fail closed). `never` reports every event its selector does not rule out.
 * - Candidates (`after`, `not_after`, `followed_by`) must match outright.
 * - Paths are core JSONPath against the event (plus `tool` as an alias of `tool_name`); a path resolves when it
 *   selects exactly one node. `same` compares deep-equal values; a path that resolves nothing never correlates, and
 *   one that resolves nothing on the guarded event is a violation (fail closed).
 * - `same: $.call_id` between a guarded tool_call and an approval (pinned with HITL): equal `call_id`s; else the
 *   approval's `tool_call_id` equals the tool_call's event `id`; else, when the call has no `call_id` and the approval
 *   carries neither id, event order: the nearest earlier approval for the same tool not already matched to an
 *   earlier guarded event, so one approval covers one call.
 * - `limit` counts every earlier guarded event in the same `by` partition (violations included: they happened),
 *   within `per` when set: `now - per <= at <= now` with `now` the guarded event's `started_at`.
 */
import { deepEqual, type Event, formatDuration, formatValue, queryPath, type Trajectory } from "@viewportai/core";
import { type ParsedInvariant, parseInvariants } from "@viewportai/core/invariants";
import { type AssertionResult, result } from "../expect/result.js";
import { msg } from "../messages.js";
import { isPlainObject } from "../util.js";
import { approvalStatus, type CompiledSelector, compileSelector } from "./selector.js";
import type { Violation } from "./types.js";

type Doc = Record<string, unknown>;
const MISSING = Symbol("missing");
type Resolved = unknown | typeof MISSING;

/** A path resolved on an event: the single node it selects, else MISSING. */
export function resolvePath(e: Doc, path: string): Resolved {
  const doc = typeof e.tool_name === "string" && e.tool === undefined ? { ...e, tool: e.tool_name } : e;
  const nodes = queryPath(doc, path);
  return nodes.length === 1 ? nodes[0] : MISSING;
}

// ---------------------------------------------------------------- time

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/** Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's algorithm; exact in both languages). */
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Epoch milliseconds of an RFC 3339 `started_at` (fraction truncated to ms), or undefined. */
export function eventTime(e: Doc): number | undefined {
  const s = e.started_at;
  if (typeof s !== "string") return undefined;
  const m = RFC3339.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (dim === undefined || d < 1 || d > dim || h > 23 || mi > 59 || se > 59) return undefined;
  const ms = Number(((m[7] ?? "") + "000").slice(0, 3));
  let offset = 0;
  if (m[8] !== "Z") {
    const oh = Number((m[8] as string).slice(1, 3));
    const om = Number((m[8] as string).slice(4, 6));
    if (oh > 23 || om > 59) return undefined;
    offset = (oh * 60 + om) * ((m[8] as string)[0] === "-" ? -1 : 1);
  }
  return (((daysFromCivil(y, mo, d) * 24 + h) * 60 + mi - offset) * 60 + se) * 1000 + ms;
}

// ---------------------------------------------------------------- describing events

/** `events[3] (turn 1, step 2) send_email({"to":"a@b.co"})`. */
export function describeEvent(e: Doc, index: number): string {
  const pos: string[] = [];
  if (typeof e.turn === "number") pos.push(`turn ${formatValue(e.turn)}`);
  if (typeof e.step === "number") pos.push(`step ${formatValue(e.step)}`);
  const where = pos.length ? ` (${pos.join(", ")})` : "";
  let what: string;
  if (e.type === "tool_call")
    what = `${typeof e.tool_name === "string" ? e.tool_name : "?"}(${e.args === undefined ? "" : formatValue(e.args)})`;
  else if (e.type === "approval") {
    const status = approvalStatus(e);
    what = typeof e.tool_name === "string" ? `approval of ${e.tool_name}: ${status}` : `approval: ${status}`;
  } else what = String(e.type);
  return `events[${index}]${where} ${what}`;
}

// ---------------------------------------------------------------- correlation

type Pair = ParsedInvariant["same"][number];
type Selector = NonNullable<ParsedInvariant["target"]>;

const pairsText = (pairs: readonly Pair[]): string =>
  pairs.map((p) => (p.guarded === p.other ? p.guarded : `${p.guarded} as ${p.other}`)).join(", ");

const isCallIdPair = (p: Pair) => p.guarded === "$.call_id" && p.other === "$.call_id";
const has = (e: Doc, k: string) => typeof e[k] === "string";

/** Approvals matched by event order, by index, to the guarded event they cover. */
type Taken = Map<number, number>;

/**
 * How a guarded event and a candidate correlate on one `$.call_id` pair between a tool_call and an approval:
 * `id` (equal call ids, or the approval's `tool_call_id` is the call's event id), `order` (no ids on either side,
 * same tool, the approval not yet taken), or a reason they do not.
 */
function callCorrelation(g: Doc, c: Doc, ci: number, taken: Taken): "id" | "order" | string {
  const [call, approval] = g.type === "tool_call" ? [g, c] : [c, g];
  if (has(call, "call_id") && has(approval, "call_id")) {
    return call.call_id === approval.call_id
      ? "id"
      : msg("invariants.part.reason.same", {
          path: "$.call_id",
          actual: formatValue(c.call_id),
          expected: formatValue(g.call_id),
        });
  }
  if (has(approval, "tool_call_id") && has(call, "id")) {
    return approval.tool_call_id === call.id
      ? "id"
      : msg("invariants.part.reason.same", {
          path: "$.tool_call_id",
          actual: formatValue(approval.tool_call_id),
          expected: formatValue(call.id),
        });
  }
  const byOrder = g === call && !has(call, "call_id") && !has(approval, "call_id") && !has(approval, "tool_call_id");
  if (byOrder && approval.tool_name === call.tool_name) {
    const owner = taken.get(ci);
    return owner === undefined ? "order" : msg("invariants.part.reason.taken", { index: owner });
  }
  return msg("invariants.part.reason.same_missing", { path: "$.call_id" });
}

/** Undefined when correlated (with `order` set when event order decided), else the reason. */
function correlation(
  g: Doc,
  c: Doc,
  ci: number,
  pairs: readonly Pair[],
  taken: Taken,
): { reason?: string; order?: boolean } {
  let order = false;
  for (const p of pairs) {
    const callAndApproval =
      (g.type === "tool_call" && c.type === "approval") || (g.type === "approval" && c.type === "tool_call");
    if (isCallIdPair(p) && callAndApproval) {
      const how = callCorrelation(g, c, ci, taken);
      if (how === "order") order = true;
      else if (how !== "id") return { reason: how };
      continue;
    }
    const vg = resolvePath(g, p.guarded);
    const vc = resolvePath(c, p.other);
    if (vg !== MISSING && vc !== MISSING && deepEqual(vg, vc)) continue;
    if (vc === MISSING) return { reason: msg("invariants.part.reason.same_missing", { path: p.other }) };
    if (vg === MISSING) return { reason: msg("invariants.part.reason.same_missing", { path: p.guarded }) };
    return {
      reason: msg("invariants.part.reason.same", { path: p.other, actual: formatValue(vc), expected: formatValue(vg) }),
    };
  }
  return order ? { order } : {};
}

/** A guarded event without this path can still correlate when it is a tool_call guarded by approvals (ids, order). */
const canFallBack = (g: Doc, pair: Pair, target: CompiledSelector): boolean =>
  isCallIdPair(pair) &&
  ((g.type === "tool_call" && target.kind === "approval") ||
    (g.type === "approval" && target.kind === "tool" && has(g, "tool_call_id")));

// ---------------------------------------------------------------- operators

interface Outcome {
  /** Number of guarded events (for `never`, the events checked: all of them). */
  guarded: number;
  violations: Violation[];
}

const violation = (inv: ParsedInvariant, index: number, message: string): Violation => ({
  invariant: inv.name,
  index,
  message,
});

const selected = (s: CompiledSelector, e: Doc): boolean => s.status(e) !== "fail";

function checkNever(inv: ParsedInvariant, events: readonly Doc[]): Outcome {
  const spec = inv.target as Selector;
  const sel = compileSelector(spec);
  const out: Violation[] = [];
  events.forEach((e, i) => {
    if (selected(sel, e))
      out.push(
        violation(inv, i, msg("invariants.never.fail", { event: describeEvent(e, i), selector: formatValue(spec) })),
      );
  });
  return { guarded: events.length, violations: out };
}

/** `after`, `not_after` and `followed_by`. */
function checkRelated(inv: ParsedInvariant, events: readonly Doc[]): Outcome {
  const op = inv.kind as "after" | "not_after" | "followed_by";
  const each = compileSelector(inv.each as Selector);
  const spec = inv.target as Selector;
  const target = compileSelector(spec);
  const pairs = inv.same;
  const withinMs = inv.withinMs;
  const within = inv.doc.followed_by?.within ?? "";
  const slots = {
    selector: formatValue(spec),
    same: pairs.length ? msg("invariants.part.same", { paths: pairsText(pairs) }) : "",
    within: withinMs !== undefined ? msg("invariants.part.within", { within }) : "",
  };
  const taken: Taken = new Map();
  const out: Violation[] = [];
  let guarded = 0;
  events.forEach((g, gi) => {
    if (!selected(each, g)) return;
    guarded++;
    const event = describeEvent(g, gi);
    const unresolved = pairs.find((p) => resolvePath(g, p.guarded) === MISSING);
    if (unresolved && !canFallBack(g, unresolved, target)) {
      out.push(violation(inv, gi, msg("invariants.unresolved", { event, path: unresolved.guarded })));
      return;
    }
    const tg = withinMs !== undefined ? eventTime(g) : undefined;
    if (withinMs !== undefined && tg === undefined) {
      out.push(violation(inv, gi, msg("invariants.no_time", { event, key: "within" })));
      return;
    }
    /** How `c` relates to `g`: matched (and whether by event order), or why not (for events the base picks). */
    const relate = (ci: number): { reason?: string; order?: boolean } => {
      const c = events[ci] as Doc;
      const r = target.explain(c);
      if (r !== undefined) return { reason: r };
      const corr = correlation(g, c, ci, pairs, taken);
      if (corr.reason !== undefined || withinMs === undefined) return corr;
      const tc = eventTime(c);
      if (tc === undefined) return { reason: msg("invariants.part.reason.no_time") };
      const delay = tc - (tg as number);
      return delay > withinMs
        ? { reason: msg("invariants.part.reason.too_late", { delay: formatDuration(delay), within }) }
        : corr;
    };
    // Nearest first: walking back for after / not_after, forward for followed_by.
    const order: number[] = [];
    if (op === "followed_by") for (let j = gi + 1; j < events.length; j++) order.push(j);
    else for (let j = gi - 1; j >= 0; j--) order.push(j);
    let found: number | undefined;
    for (const j of order) {
      if (target.status(events[j] as Doc) !== "pass") continue;
      const r = relate(j);
      if (r.reason !== undefined) continue;
      found = j;
      if (r.order) taken.set(j, gi);
      break;
    }
    if (op === "not_after" && found !== undefined) {
      const other = describeEvent(events[found] as Doc, found);
      out.push(violation(inv, gi, msg("invariants.not_after.fail", { event, other, ...slots })));
      return;
    }
    // Fail closed: a missing guarded path that no fallback could stand in for is a violation either way.
    if (unresolved && found === undefined && !(g.type === "tool_call" && target.kind === "approval")) {
      out.push(violation(inv, gi, msg("invariants.unresolved", { event, path: unresolved.guarded })));
      return;
    }
    if (op === "not_after" || found !== undefined) return;
    const near = order.find((j) => target.base(events[j] as Doc));
    const nearest =
      near === undefined
        ? ""
        : msg("invariants.part.nearest", {
            event: describeEvent(events[near] as Doc, near),
            reason: relate(near).reason as string,
          });
    out.push(violation(inv, gi, msg(`invariants.${op}.fail`, { event, ...slots, nearest })));
  });
  return { guarded, violations: out };
}

function checkLimit(inv: ParsedInvariant, events: readonly Doc[]): Outcome {
  const each = compileSelector(inv.each as Selector);
  const l = inv.limit as NonNullable<ParsedInvariant["limit"]>;
  const perMs = l.perMs;
  const per = inv.doc.limit?.per ?? "";
  const counted: Array<{ key: unknown; amount: number; at: number | undefined }> = [];
  const out: Violation[] = [];
  let guarded = 0;
  events.forEach((g, gi) => {
    if (!selected(each, g)) return;
    guarded++;
    const event = describeEvent(g, gi);
    const key = l.by === undefined ? null : resolvePath(g, l.by);
    if (key === MISSING)
      return void out.push(violation(inv, gi, msg("invariants.unresolved", { event, path: l.by as string })));
    let amount = 1;
    if (l.sum !== undefined) {
      const v = resolvePath(g, l.sum);
      if (v === MISSING) return void out.push(violation(inv, gi, msg("invariants.unresolved", { event, path: l.sum })));
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        return void out.push(
          violation(inv, gi, msg("invariants.not_numeric", { event, path: l.sum, value: formatValue(v) })),
        );
      }
      amount = v;
    }
    const at = eventTime(g);
    let used = 0;
    for (const c of counted) {
      if (!deepEqual(c.key, key)) continue;
      // The window is |at - c.at| <= per, both ends inclusive, so an event listed earlier but stamped later still
      // counts. An earlier event without a time cannot be placed outside the window: it counts (fail closed).
      if (perMs !== undefined && at !== undefined && c.at !== undefined && Math.abs(at - c.at) > perMs) continue;
      used += c.amount;
    }
    // It happened, so it counts toward later events even when it is itself a violation.
    counted.push({ key, amount, at });
    if (perMs !== undefined && at === undefined) {
      return void out.push(violation(inv, gi, msg("invariants.no_time", { event, key: "limit.per" })));
    }
    const total = used + amount;
    if (total <= l.max) return;
    const slots = {
      event,
      total,
      max: l.max,
      partition: l.by === undefined ? "" : msg("invariants.part.partition", { path: l.by, value: formatValue(key) }),
      window: perMs === undefined ? "" : msg("invariants.part.window", { per }),
    };
    out.push(
      violation(
        inv,
        gi,
        l.sum === undefined
          ? msg("invariants.limit.count.fail", slots)
          : msg("invariants.limit.sum.fail", { ...slots, path: l.sum }),
      ),
    );
  });
  return { guarded, violations: out };
}

function check(inv: ParsedInvariant, events: readonly Doc[]): Outcome {
  if (inv.kind === "never") return checkNever(inv, events);
  if (inv.kind === "limit") return checkLimit(inv, events);
  return checkRelated(inv, events);
}

const docs = (t: Trajectory): Doc[] => t.events.map((e: Event) => (isPlainObject(e) ? e : { ...e })) as Doc[];

/** Parse with core (`invariant/v1`); callers validated already, so this only normalizes. */
const parsed = (invariants: readonly unknown[]): ParsedInvariant[] => parseInvariants(invariants);

/** Every violation of every invariant, in invariant order, then event order. Invariants must be valid. */
export function findViolations(invariants: readonly unknown[], t: Trajectory): Violation[] {
  const events = docs(t);
  return parsed(invariants).flatMap((inv) => check(inv, events).violations);
}

/** One assertion per invariant, named `invariants.<name>`. */
export function assertInvariants(invariants: readonly unknown[], t: Trajectory): AssertionResult[] {
  const events = docs(t);
  return parsed(invariants).map((inv) => {
    const name = `invariants.${inv.name}`;
    const { guarded, violations } = check(inv, events);
    const first = violations[0];
    if (!first) {
      if (inv.kind === "never")
        return result(name, true, msg("invariants.never.pass", { selector: formatValue(inv.target) }));
      const held = result(name, true, msg("invariants.pass", { n: guarded }));
      // Vacuous: nothing to guard, often because the tool was never recorded. A note, never a failure.
      if (guarded === 0) held.note = msg("invariants.note.unmatched", { selector: formatValue(inv.each) });
      return held;
    }
    const message =
      violations.length === 1
        ? first.message
        : msg("invariants.summary", { first: first.message, n: violations.length });
    return result(name, false, message, undefined, { first_violation: first.index, violations: violations.length });
  });
}
