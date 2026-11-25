import { inRange, match, showRange } from "../matchers.js";
import { trajectoryCost } from "../pricing.js";
import type { Budget, BudgetLimit, Case, Matcher } from "../schema.js";
import { modelCalls, totalLatencyMs, type Trajectory } from "../trajectory.js";
import { assertTools, normalizeToolsExpect } from "./tools.js";
import { bad, ok, type AssertionResult, type EvalContext } from "./types.js";

export * from "./types.js";
export { assertTools, normalizeToolsExpect } from "./tools.js";

const limitOf = (b: BudgetLimit) => (typeof b === "number" ? b : b.max);

function fmtUsd(n: number): string {
  return `$${n < 0.01 ? n.toFixed(6) : n.toFixed(4)}`;
}

export function assertBudget(budget: Budget, traj: Trajectory, ctx: EvalContext): AssertionResult[] {
  const out: AssertionResult[] = [];
  const calls = modelCalls(traj);
  const input = calls.reduce((s, c) => s + c.input_tokens, 0);
  const output = calls.reduce((s, c) => s + c.output_tokens, 0);

  const check = (name: string, actual: number, limit: BudgetLimit | undefined, unit: string, fmt = (n: number) => `${n}${unit}`) => {
    if (limit === undefined) return;
    const max = limitOf(limit);
    out.push(
      actual <= max
        ? ok(`budget.${name}`, `${fmt(actual)} <= ${fmt(max)}`)
        : bad(`budget.${name}`, `${fmt(actual)} exceeds budget ${fmt(max)}`),
    );
  };

  check("tokens", input + output, budget.tokens, " tokens");
  check("input_tokens", input, budget.input_tokens, " tokens");
  check("output_tokens", output, budget.output_tokens, " tokens");
  check("latency_ms", totalLatencyMs(traj), budget.latency_ms, "ms");

  if (budget.cost_usd !== undefined) {
    const cost = trajectoryCost(traj, ctx.prices);
    if (cost.unpriced.length) {
      out.push(
        bad(
          "budget.cost_usd",
          `cannot price model(s) ${cost.unpriced.join(", ")}: add them to \`pricing\` in config or report cost in the trajectory`,
        ),
      );
    } else {
      check("cost_usd", cost.usd, budget.cost_usd, "", fmtUsd);
    }
  }
  return out;
}

export async function assertOutput(spec: Matcher | Matcher[], traj: Trajectory, ctx: EvalContext): Promise<AssertionResult[]> {
  // A top-level array is a list of matchers that must all pass. To compare the output to a
  // literal array, use `output: { equals: [...] }`.
  const matchers = Array.isArray(spec) ? spec : [spec];
  const out: AssertionResult[] = [];
  for (const [i, m] of matchers.entries()) {
    const name = matchers.length === 1 ? "output" : `output[${i}]`;
    const failures = await match(m, traj.output, ctx.match, "output");
    out.push(failures.length ? bad(name, failures.join("; ")) : ok(name, "matched"));
  }
  return out;
}

/** Evaluate every expectation of a case against one trajectory. */
export async function evaluate(c: Case, traj: Trajectory, ctx: EvalContext): Promise<AssertionResult[]> {
  const e = c.expect;
  const out: AssertionResult[] = [];

  // Error handling comes first: an unexpected crash makes the other assertions noise.
  const errorSpec = e.error ?? false;
  if (errorSpec === false) {
    if (traj.error !== undefined) return [bad("error", `agent threw: ${traj.error}`)];
  } else if (traj.error === undefined) {
    out.push(bad("error", "expected the agent to fail, but it succeeded"));
  } else if (errorSpec === true) {
    out.push(ok("error", `agent failed as expected: ${traj.error}`));
  } else {
    const f = await match(errorSpec, traj.error, ctx.match, "error");
    out.push(f.length ? bad("error", f.join("; ")) : ok("error", "agent failed as expected"));
  }

  if (e.tools !== undefined) out.push(...(await assertTools(normalizeToolsExpect(e.tools), traj, ctx)));

  if (e.model_calls !== undefined) {
    const n = modelCalls(traj).length;
    out.push(
      inRange(n, e.model_calls)
        ? ok("model_calls", `${n} model calls`)
        : bad("model_calls", `expected ${showRange(e.model_calls)} model calls; got ${n}`),
    );
  }

  if (e.budget) out.push(...assertBudget(e.budget, traj, ctx));
  if (e.output !== undefined) out.push(...(await assertOutput(e.output, traj, ctx)));

  for (const custom of e.custom ?? []) {
    const name = `custom:${custom.use}`;
    const plugin = ctx.plugins[custom.use];
    if (!plugin) {
      out.push(bad(name, `no assertion plugin named "${custom.use}" in config`));
      continue;
    }
    try {
      const r = await plugin({ trajectory: traj, options: custom.with, case: c, prices: ctx.prices });
      const res = typeof r === "boolean" ? { pass: r } : r;
      out.push({ name, pass: res.pass, message: res.message ?? (res.pass ? "passed" : "failed") });
    } catch (err) {
      out.push(bad(name, `plugin threw: ${(err as Error).message}`));
    }
  }
  return out;
}
