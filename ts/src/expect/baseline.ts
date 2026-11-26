/**
 * `expect.baseline`: assertions on the TrajectoryDiff between a run and its baseline, the imported trajectory the
 * fixture keeps (DESIGN 20.3). Results come after every other group: `baseline.tools`, `baseline.output`,
 * `baseline.cost_usd`. Python's `_expect/baseline.py` is the twin, pinned by spec/conformance/runner/baseline.yaml.
 */
import type { Trajectory } from "@viewportai/core";
import type { BaselineExpect } from "../case/types.js";
import { type DiffStep, trajectoryDiff } from "../diff/index.js";
import { msg, usd } from "../messages.js";
import { roundUsd } from "../pricing.js";
import { type AssertionResult, type EvalContext, evaluate } from "./evaluate.js";
import { result } from "./result.js";

/** `~ issue_refund ($.amount)`, `+ send_email`, `- escalate`. */
function change(s: DiffStep): string {
  if (s.op === "added") return `+ ${s.tool}`;
  if (s.op === "removed") return `- ${s.tool}`;
  return `~ ${s.tool} (${(s.args ?? []).map((a) => a.path).join(", ")})`;
}

/** The cost limit: the baseline plus a percentage of it (`"20%"`) or plus US dollars. */
function limitOf(base: number, max: number | string): { limit: number; allowance: string } {
  if (typeof max === "string") {
    const pct = Number(max.slice(0, -1));
    return { limit: roundUsd(base * (1 + pct / 100)), allowance: max };
  }
  return { limit: roundUsd(base + max), allowance: usd(max) };
}

export async function assertBaseline(
  spec: BaselineExpect | undefined,
  t: Trajectory,
  baseline: Trajectory | undefined,
  ctx: EvalContext,
): Promise<AssertionResult[]> {
  if (spec === undefined) return [];
  const keys = (["tools", "output", "cost_usd"] as const).filter((k) => spec[k] !== undefined);
  if (!baseline) return keys.map((k) => result(`baseline.${k}`, false, msg("baseline.missing")));
  const d = trajectoryDiff(baseline, t, { prices: ctx.prices });
  const out: AssertionResult[] = [];
  if (spec.tools !== undefined) {
    const changed = d.steps.filter((s) => s.op !== "same");
    const names = (side: "baseline" | "candidate") => d.steps.filter((s) => s[side] !== undefined).map((s) => s.tool);
    const total = names("baseline").length + names("candidate").length;
    const score = total === 0 ? 1 : (2 * (d.steps.length - changed.length)) / total;
    out.push(
      changed.length === 0
        ? result("baseline.tools", true, msg("baseline.tools.pass", { n: d.steps.length }), undefined, undefined, score)
        : result(
            "baseline.tools",
            false,
            msg("baseline.tools.fail", { changes: changed.map(change).join(", ") }),
            names("baseline"),
            names("candidate"),
            score,
          ),
    );
  }
  if (spec.output !== undefined) {
    for (const r of await evaluate({ output: spec.output }, t, ctx)) out.push({ ...r, name: `baseline.${r.name}` });
  }
  if (spec.cost_usd !== undefined) {
    const { baseline: base, candidate } = d.deltas.cost_usd;
    if (base === null || candidate === null) {
      out.push(
        result(
          "baseline.cost_usd",
          false,
          msg("baseline.cost_usd.unknown", { side: base === null ? "baseline" : "run" }),
        ),
      );
    } else {
      const { limit, allowance } = limitOf(base, spec.cost_usd.max_increase);
      const slots = { actual: usd(candidate), limit: usd(limit), baseline: usd(base), allowance };
      out.push(
        candidate <= limit
          ? result("baseline.cost_usd", true, msg("baseline.cost_usd.pass", slots), limit, candidate)
          : result("baseline.cost_usd", false, msg("baseline.cost_usd.fail", slots), limit, candidate),
      );
    }
  }
  return out;
}
