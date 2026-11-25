/**
 * `--accept`: fill `~` placeholders in `expect` from what a run actually did, then let the diff be the review.
 * Fills `<group>.exactly` (tools, agents, skills, handoffs, approvals, gated), `model_calls`, and `budget.*` rounded up with
 * headroom. Never touches a value that is written. Comments and formatting survive (yaml Document API).
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type AgentEvent, eventsOf, type Trajectory } from "@viewportai/core";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { LoadedCase } from "../case/load.js";
import { type PriceTable, trajectoryCost } from "../pricing.js";
import type { Verdict } from "../run/runner.js";
import {
  approvalRequests,
  gatedEvents,
  latencyMs,
  loadedSkills,
  modelCalls,
  tokenTotals,
  toolNames,
} from "../trajectory.js";

export interface AcceptResult {
  /** Absolute path of the rewritten file. */
  file: string;
  /** Dotted paths that were filled, e.g. `refund.expect.tools.exactly`. */
  filled: string[];
}

export interface AcceptOptions {
  /** Fraction added to budgets before rounding up. Default 0.2. */
  headroom?: number;
  prices: PriceTable;
}

/** Round up to two significant digits: 0.00492 -> 0.005, 1234 -> 1300. */
export function roundUp2(x: number): number {
  if (x <= 0) return 0;
  const step = 10 ** (Math.floor(Math.log10(x)) - 1);
  return Number((Math.ceil(x / step - 1e-9) * step).toPrecision(2));
}

const names = (xs: ReadonlyArray<string | undefined>): string[] => xs.filter((x): x is string => x !== undefined);

const SEQUENCES: Readonly<Record<string, (t: Trajectory) => string[]>> = {
  tools: toolNames,
  agents: (t) => names(eventsOf(t, "agent").map((e) => (e as AgentEvent).name)),
  skills: (t) => names(loadedSkills(t).map((s) => s.skill)),
  handoffs: (t) => names(eventsOf(t, "handoff").map((h) => h.to_agent)),
  approvals: (t) => approvalRequests(t).map((r) => r.tool_name),
  gated: (t) => names(gatedEvents(t).map((a) => a.tool_name)),
};

/** What each placeholder path becomes for one trajectory; undefined when it cannot be known (unpriced cost). */
export function placeholderValues(t: Trajectory, options: AcceptOptions): Map<string, unknown> {
  const up = (x: number) => Math.ceil(x * (1 + (options.headroom ?? 0.2)) - 1e-9);
  const tokens = tokenTotals(t);
  const cost = trajectoryCost(t, options.prices);
  const out = new Map<string, unknown>();
  for (const [group, pick] of Object.entries(SEQUENCES)) out.set(`${group}.exactly`, pick(t));
  out.set("model_calls", modelCalls(t).length);
  out.set("budget.tokens", up(tokens.tokens));
  out.set("budget.input_tokens", up(tokens.input_tokens));
  out.set("budget.output_tokens", up(tokens.output_tokens));
  out.set("budget.latency_ms", up(latencyMs(t)));
  if (!cost.unpriced.length) out.set("budget.cost_usd", roundUp2(cost.usd * (1 + (options.headroom ?? 0.2))));
  return out;
}

/** Fill placeholders for every verdict that has a run with a trajectory. Returns one entry per rewritten file. */
export async function acceptPlaceholders(
  cases: readonly LoadedCase[],
  verdicts: readonly Verdict[],
  options: AcceptOptions,
): Promise<AcceptResult[]> {
  const byId = new Map(cases.map((lc) => [lc.case.id, lc]));
  const byFile = new Map<string, Array<{ lc: LoadedCase; t: Trajectory }>>();
  for (const v of verdicts) {
    const lc = byId.get(v.id);
    const t = v.runs[0]?.trajectory;
    if (!lc || !t) continue;
    const file = resolve(lc.file);
    byFile.set(file, [...(byFile.get(file) ?? []), { lc, t }]);
  }
  const results: AcceptResult[] = [];
  for (const [file, entries] of byFile) {
    const doc = parseDocument(await readFile(file, "utf8"));
    const suite = isMap(doc.contents) && isSeq(doc.get("cases"));
    const filled: string[] = [];
    for (const { lc, t } of entries) {
      const base = suite ? ["cases", lc.index, "expect"] : ["expect"];
      for (const [path, value] of placeholderValues(t, options)) {
        if (value === undefined) continue;
        const full = [...base, ...path.split(".")];
        const node = doc.getIn(full, true);
        if (!isScalar(node) || node.value !== null) continue;
        const replacement = doc.createNode(value);
        if (isSeq(replacement)) replacement.flow = true;
        doc.setIn(full, replacement);
        filled.push(`${lc.case.id}.expect.${path}`);
      }
    }
    if (filled.length) {
      await writeFile(file, doc.toString({ lineWidth: 0 }));
      results.push({ file, filled });
    }
  }
  return results;
}
