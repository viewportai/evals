/**
 * `evaluate(expect, trajectory, ctx)`: the one evaluation engine behind YAML cases, `t.meets()`, `t.called()` and
 * the vitest matchers. A pure function of its inputs (plus judges, which the runner caches), so Python and
 * TypeScript produce byte-identical results for the same inputs. Groups are evaluated in a fixed order:
 * error, tools, model_calls, budget, output, approvals, skills, agents, handoffs, events, use.
 */
import {
  type CompiledMatcher,
  compileMatcher,
  formatRange,
  inRange,
  type Matcher,
  type MatchFailure,
  type MatchOptions,
  type ToolCallEvent,
  type Trajectory,
} from "@viewportai/core";
import type {
  ApprovalsExpect,
  BudgetKey,
  Case,
  ErrorExpect,
  Expect,
  Names,
  SequenceExpect,
  ToolCallExpect,
  ToolsExpect,
} from "../case/types.js";
import { errorText, failures, msg, usd } from "../messages.js";
import { type PriceTable, trajectoryCost } from "../pricing.js";
import {
  agentRan,
  agentSubtree,
  eventsOf,
  failed,
  latencyMs,
  loadedSkills,
  modelCalls,
  tokenTotals,
  toolCalls,
  within,
} from "../trajectory.js";
import { isPlainObject, joinPath } from "../util.js";
import { type AssertionResult, result, sortedEntries } from "./result.js";
import { assertSequence } from "./sequence.js";

export type { AssertionResult } from "./result.js";

/** What an assertion plugin returns. */
export type PluginOutcome = boolean | { passed: boolean; message?: string; score?: number };

export interface PluginArgs<O = unknown> {
  trajectory: Trajectory;
  options: O;
  case?: Case;
}

/** A named assertion usable from YAML `use:`. */
export type AssertionPlugin<O = unknown> = (args: PluginArgs<O>) => PluginOutcome | Promise<PluginOutcome>;

export interface EvalContext {
  prices: PriceTable;
  /** Judges for `judge` matchers (the runner wraps them with the fixture's judgment cache). */
  judge?: MatchOptions["judge"];
  plugins?: Readonly<Record<string, AssertionPlugin>>;
  case?: Case;
  signal?: AbortSignal;
}

// ---------------------------------------------------------------- matcher compilation (memoized per spec object)

const compiled = new WeakMap<object, CompiledMatcher>();
function compile(spec: Matcher, at: string): CompiledMatcher {
  if (spec !== null && typeof spec === "object") {
    const hit = compiled.get(spec);
    if (hit) return hit;
    const c = compileMatcher(spec, { at });
    compiled.set(spec, c);
    return c;
  }
  return compileMatcher(spec, { at });
}

async function matchFailures(
  spec: Matcher,
  value: unknown,
  at: string,
  ctx: EvalContext,
): Promise<{ failures: MatchFailure[]; score?: number }> {
  const m = compile(spec, at);
  let score: number | undefined;
  const judge = ctx.judge;
  const options: MatchOptions = {};
  if (judge) {
    options.judge =
      typeof judge === "function"
        ? async (req) => {
            const v = await judge(req);
            if (typeof v.score === "number") score = v.score;
            return v;
          }
        : judge;
  }
  if (ctx.signal) options.signal = ctx.signal;
  const r = m.usesJudge ? await m.matchAsync(value, options) : m.match(value);
  return score === undefined ? { failures: [...r.failures] } : { failures: [...r.failures], score };
}

// ---------------------------------------------------------------- helpers

const asSequence = <T extends SequenceExpect>(v: Names | T | undefined): T | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? ({ called: v } as T) : v;

const FENCE = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```/;
const JSON_OPS = new Set(["json_schema", "jsonpath"]);

/** For `json_schema` / `jsonpath` matchers on a string holding a fenced json block, match the block's content. */
function unwrapFence(spec: Matcher, value: unknown): unknown {
  if (typeof value !== "string" || !isPlainObject(spec)) return value;
  if (!Object.keys(spec).some((k) => JSON_OPS.has(k))) return value;
  try {
    JSON.parse(value);
    return value;
  } catch {
    const m = FENCE.exec(value);
    return m ? m[1] : value;
  }
}

// ---------------------------------------------------------------- groups

/** Rendered failures of an ErrorExpect object against an ErrorInfo, under `at` (e.g. `error`). */
async function errorFailures(
  spec: Exclude<ErrorExpect, boolean>,
  e: { type: string; message: string },
  ctx: EvalContext,
  at: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const k of ["type", "message"] as const) {
    const m = spec[k];
    if (m === undefined) continue;
    const where = joinPath(at, k);
    const f = (await matchFailures(m, e[k], where, ctx)).failures;
    if (f.length) out.push(failures(where, f));
  }
  return out;
}

async function callFailures(m: ToolCallExpect, c: ToolCallEvent, ctx: EvalContext): Promise<string[]> {
  const out: string[] = [];
  if (m.args !== undefined) {
    const f = (await matchFailures(m.args, c.args, "args", ctx)).failures;
    if (f.length) out.push(failures("args", f));
  }
  if (m.result !== undefined) {
    const f = (await matchFailures(m.result, c.result, "result", ctx)).failures;
    if (f.length) out.push(failures("result", f));
  }
  if (m.error !== undefined) {
    const err = failed(c) ? (c.error as { type: string; message: string }) : undefined;
    if (m.error === false) {
      if (err) out.push(msg("tools.calls.error_unexpected", { error: errorText(err) }));
    } else if (!err) {
      out.push(msg("tools.calls.error_missing"));
    } else if (m.error !== true) {
      out.push(...(await errorFailures(m.error, err, ctx, "error")));
    }
  }
  return out;
}

async function assertCall(m: ToolCallExpect, i: number, t: Trajectory, ctx: EvalContext): Promise<AssertionResult> {
  const name = `tools.calls[${i}](${m.tool_name})`;
  const scope = m.agent === undefined ? undefined : agentSubtree(t, m.agent);
  let candidates = t.events
    .map((e, idx) => [e, idx] as const)
    .filter(
      ([e, idx]) =>
        e.type === "tool_call" &&
        (e as ToolCallEvent).tool_name === m.tool_name &&
        (scope === undefined || scope.has(idx)),
    )
    .map(([e]) => e as ToolCallEvent);
  const total0 = candidates.length;

  if (total0 === 0) {
    if (m.count !== undefined && inRange(0, m.count))
      return result(name, true, msg("tools.calls.count.pass", { n: 0 }), m.count, 0);
    return result(name, false, msg("tools.calls.none", { tool: m.tool_name }));
  }
  const which = m.which ?? "any";
  if (typeof which === "number") {
    const c = candidates[which - 1];
    if (!c)
      return result(name, false, msg("tools.calls.missing_index", { index: which, tool: m.tool_name, n: total0 }));
    candidates = [c];
  } else if (which === "first") candidates = candidates.slice(0, 1);
  else if (which === "last") candidates = candidates.slice(-1);

  const per: string[][] = [];
  for (const c of candidates) per.push(await callFailures(m, c, ctx));
  const passing = per.filter((f) => f.length === 0).length;
  const total = candidates.length;

  if (m.count !== undefined) {
    return inRange(passing, m.count)
      ? result(name, true, msg("tools.calls.count.pass", { n: passing }), m.count, passing)
      : result(
          name,
          false,
          msg("tools.calls.count.fail", { range: formatRange(m.count), tool: m.tool_name, n: passing }),
          m.count,
          passing,
        );
  }
  if (which === "all") {
    const bad = per.findIndex((f) => f.length > 0);
    return bad < 0
      ? result(name, true, msg("tools.calls.all.pass", { total }))
      : result(
          name,
          false,
          msg("tools.calls.all.fail", { index: bad + 1, total, failures: (per[bad] as string[]).join("; ") }),
        );
  }
  if (passing > 0) return result(name, true, msg("tools.calls.any.pass", { passing, total }));
  let closest = per[0] as string[];
  for (const f of per) if (f.length < closest.length) closest = f;
  return total === 1
    ? result(name, false, msg("tools.calls.one.fail", { failures: closest.join("; ") }))
    : result(name, false, msg("tools.calls.closest.fail", { failures: closest.join("; "), total }));
}

async function assertTools(spec: ToolsExpect, t: Trajectory, ctx: EvalContext): Promise<AssertionResult[]> {
  const calls = toolCalls(t);
  const out = assertSequence(
    "tools",
    spec,
    calls.map((c) => c.tool_name),
  );
  if (spec.no_errors) {
    const bad = calls.filter(failed);
    out.push(
      bad.length
        ? result(
            "tools.no_errors",
            false,
            msg("tools.no_errors.fail", {
              errors: bad
                .map((c) => `${c.tool_name}: ${errorText(c.error as { type: string; message: string })}`)
                .join("; "),
            }),
          )
        : result("tools.no_errors", true, msg("tools.no_errors.pass")),
    );
  }
  for (const [i, m] of (spec.calls ?? []).entries()) out.push(await assertCall(m, i, t, ctx));
  return out;
}

const BUDGET_KEYS: readonly BudgetKey[] = ["tokens", "input_tokens", "output_tokens", "cost_usd", "latency_ms"];

export function assertBudget(spec: NonNullable<Expect["budget"]>, t: Trajectory, ctx: EvalContext): AssertionResult[] {
  const out: AssertionResult[] = [];
  const totals = tokenTotals(t);
  for (const k of BUDGET_KEYS) {
    if (!(k in spec)) continue;
    const limit = spec[k];
    const name = `budget.${k}`;
    if (limit === null || limit === undefined) {
      out.push(result(name, false, msg("seq.placeholder"), null));
      continue;
    }
    let actual: number;
    let fmt: (n: number) => string;
    if (k === "cost_usd") {
      const cost = trajectoryCost(t, ctx.prices);
      if (cost.unpriced.length) {
        out.push(result(name, false, msg("budget.unpriced", { names: cost.unpriced.join(", ") }), limit));
        continue;
      }
      actual = cost.usd;
      fmt = usd;
    } else if (k === "latency_ms") {
      actual = latencyMs(t);
      fmt = (n) => msg("budget.latency.unit", { n });
    } else {
      actual = totals[k];
      fmt = (n) => msg("budget.tokens.unit", { n });
    }
    out.push(
      actual <= limit
        ? result(name, true, msg("budget.pass", { actual: fmt(actual), limit: fmt(limit) }), limit, actual)
        : result(name, false, msg("budget.fail", { actual: fmt(actual), limit: fmt(limit) }), limit, actual),
    );
  }
  return out;
}

async function assertOutput(spec: Matcher | Matcher[], t: Trajectory, ctx: EvalContext): Promise<AssertionResult[]> {
  const list = Array.isArray(spec) ? spec : [spec];
  const out: AssertionResult[] = [];
  for (const [i, m] of list.entries()) {
    const name = Array.isArray(spec) ? `output[${i}]` : "output";
    const r = await matchFailures(m, unwrapFence(m, t.output), name, ctx);
    out.push(
      r.failures.length
        ? result(
            name,
            false,
            msg("output.fail", { failures: failures("output", r.failures) }),
            undefined,
            undefined,
            r.score,
          )
        : result(name, true, msg("output.pass"), undefined, undefined, r.score),
    );
  }
  return out;
}

/** An approval's final status. A policy-only outcome carries just a decision: allow is approved, deny is denied. */
const DECISION_STATUS: Readonly<Record<string, string>> = { allow: "approved", deny: "denied", ask: "pending" };
const approvalStatus = (a: { status?: string; decision?: string }): string =>
  a.status ?? DECISION_STATUS[a.decision ?? ""] ?? a.decision ?? "pending";

function assertApprovals(spec: ApprovalsExpect, t: Trajectory): AssertionResult[] {
  const approvals = eventsOf(t, "approval").filter((a) => typeof a.tool_name === "string");
  const out = assertSequence(
    "approvals",
    spec,
    approvals.map((a) => a.tool_name as string),
  );
  for (const [tool, want] of sortedEntries(spec.status ?? {})) {
    const name = `approvals.status.${tool}`;
    const mine = approvals.filter((a) => a.tool_name === tool);
    if (!mine.length) {
      out.push(result(name, false, msg("approvals.status.none", { tool }), want));
      continue;
    }
    const statuses = mine.map(approvalStatus);
    out.push(
      statuses.every((s) => s === want)
        ? result(name, true, msg("approvals.status.pass", { tool, status: want }), want, statuses)
        : result(
            name,
            false,
            msg("approvals.status.fail", { tool, status: want, names: statuses.join(", ") }),
            want,
            statuses,
          ),
    );
  }
  if (spec.before_side_effect) {
    const name = "approvals.before_side_effect";
    let bad: string | undefined;
    const tools: string[] = [];
    for (const a of approvals) if (!tools.includes(a.tool_name as string)) tools.push(a.tool_name as string);
    for (const tool of tools) {
      const firstApproval = t.events.findIndex(
        (e) => e.type === "approval" && (e as { tool_name?: string }).tool_name === tool,
      );
      const firstCall = t.events.findIndex((e) => e.type === "tool_call" && (e as ToolCallEvent).tool_name === tool);
      if (firstCall >= 0 && firstCall < firstApproval) {
        bad = tool;
        break;
      }
    }
    out.push(
      bad === undefined
        ? result(name, true, msg("approvals.before_side_effect.pass"))
        : result(name, false, msg("approvals.before_side_effect.fail", { tool: bad })),
    );
  }
  return out;
}

// ---------------------------------------------------------------- evaluate

/** Groups that read what the agent did. With any of them present, a run that captured nothing cannot be judged. */
const TRAJECTORY_GROUPS = [
  "tools",
  "model_calls",
  "budget",
  "approvals",
  "skills",
  "agents",
  "handoffs",
  "events",
] as const;

/** True when `expect` asserts on captured events (not only on output, error or plugins). */
export const readsTrajectory = (expect: Expect | undefined): boolean =>
  expect !== undefined && TRAJECTORY_GROUPS.some((g) => expect[g] !== undefined);

/** Evaluate every expectation against one trajectory. Never throws for a failed expectation; returns results. */
export async function evaluate(
  expect: Expect | undefined,
  t: Trajectory,
  ctx: EvalContext,
): Promise<AssertionResult[]> {
  const e = expect ?? {};
  const out: AssertionResult[] = [];
  const runError = failed(t) ? (t.error as { type: string; message: string }) : undefined;

  // Error first: an unexpected crash makes every other assertion noise.
  const errorSpec = e.error ?? false;
  if (errorSpec === false) {
    if (runError)
      return [result("error", false, msg("run.agent_failed", { error: errorText(runError) }), false, runError)];
  } else if (!runError) {
    out.push(result("error", false, msg("error.expected_failure_missing"), true, null));
  } else if (errorSpec === true) {
    out.push(result("error", true, msg("error.failed_as_expected", { error: errorText(runError) }), true, runError));
  } else {
    const f = await errorFailures(errorSpec, runError, ctx, "error");
    out.push(
      f.length
        ? result("error", false, msg("error.mismatch", { failures: f.join("; ") }), undefined, runError)
        : result("error", true, msg("error.failed_as_expected", { error: errorText(runError) }), undefined, runError),
    );
  }

  const tools = asSequence<ToolsExpect>(e.tools);
  if (tools) out.push(...(await assertTools(tools, t, ctx)));

  if (e.model_calls !== undefined) {
    const n = modelCalls(t).length;
    if (e.model_calls === null) out.push(result("model_calls", false, msg("seq.placeholder"), null, n));
    else
      out.push(
        inRange(n, e.model_calls)
          ? result("model_calls", true, msg("model_calls.pass", { n }), e.model_calls, n)
          : result(
              "model_calls",
              false,
              msg("model_calls.fail", { range: formatRange(e.model_calls), n }),
              e.model_calls,
              n,
            ),
      );
  }

  if (e.budget) out.push(...assertBudget(e.budget, t, ctx));
  if (e.output !== undefined) out.push(...(await assertOutput(e.output, t, ctx)));

  const approvals = asSequence<ApprovalsExpect>(e.approvals);
  if (approvals) out.push(...assertApprovals(approvals, t));

  const skills = asSequence(e.skills);
  if (skills) {
    const loaded = loadedSkills(t);
    out.push(
      ...assertSequence(
        "skills",
        skills,
        loaded.map((s) => s.skill),
      ),
    );
    if (skills.tokens !== undefined) {
      const n = loaded.reduce((s, x) => s + (x.tokens ?? 0), 0);
      const fmt = (x: number) => msg("budget.tokens.unit", { n: x });
      out.push(
        n <= skills.tokens
          ? result(
              "skills.tokens",
              true,
              msg("budget.pass", { actual: fmt(n), limit: fmt(skills.tokens) }),
              skills.tokens,
              n,
            )
          : result(
              "skills.tokens",
              false,
              msg("budget.fail", { actual: fmt(n), limit: fmt(skills.tokens) }),
              skills.tokens,
              n,
            ),
      );
    }
  }

  const agents = asSequence(e.agents);
  if (agents) {
    out.push(
      ...assertSequence(
        "agents",
        agents,
        eventsOf(t, "agent").map((a) => a.name),
      ),
    );
    for (const [agent, sub] of sortedEntries(agents.within ?? {})) {
      const prefix = `agents.within.${agent}`;
      if (!agentRan(t, agent)) {
        out.push(result(prefix, false, msg("agents.within.missing", { agent })));
        continue;
      }
      for (const r of await evaluate(sub, within(t, agent), ctx)) out.push({ ...r, name: `${prefix}.${r.name}` });
    }
  }

  const handoffs = asSequence(e.handoffs);
  if (handoffs)
    out.push(
      ...assertSequence(
        "handoffs",
        handoffs,
        eventsOf(t, "handoff").map((h) => h.to_agent),
      ),
    );

  for (const [i, ev] of (e.events ?? []).entries()) {
    const name = `events[${i}](${ev.type})`;
    let n = 0;
    for (const x of t.events) {
      if (x.type !== ev.type) continue;
      if (ev.where === undefined || (await matchFailures(ev.where, x, `events[${i}].where`, ctx)).failures.length === 0)
        n++;
    }
    const range = ev.count ?? { min: 1 };
    out.push(
      inRange(n, range)
        ? result(name, true, msg("events.pass", { n, type: ev.type }), range, n)
        : result(name, false, msg("events.fail", { range: formatRange(range), type: ev.type, n }), range, n),
    );
  }

  for (const item of e.use ?? []) {
    const [pluginName, options] =
      typeof item === "string" ? [item, undefined] : (Object.entries(item)[0] as [string, unknown]);
    const name = `use:${pluginName}`;
    const plugin = ctx.plugins?.[pluginName];
    if (!plugin) {
      out.push(result(name, false, msg("use.not_found", { name: pluginName })));
      continue;
    }
    try {
      const args: PluginArgs = { trajectory: t, options };
      if (ctx.case) args.case = ctx.case;
      const r = await plugin(args);
      const o = typeof r === "boolean" ? { passed: r } : r;
      out.push(
        result(name, o.passed, o.message ?? msg(o.passed ? "use.pass" : "use.fail"), undefined, undefined, o.score),
      );
    } catch (err) {
      out.push(result(name, false, msg("use.threw", { message: err instanceof Error ? err.message : String(err) })));
    }
  }
  return out;
}
