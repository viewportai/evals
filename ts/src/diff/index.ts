/**
 * TrajectoryDiff (`evals/trajectory_diff/v1`): what changed between a baseline run and a candidate. Tool calls are
 * aligned by a longest common subsequence of tool names; aligned calls with different arguments are `changed` with
 * per-path argument diffs; the rest are `added` or `removed`. Plus the output, deltas for model calls, tokens, cost
 * and latency, and invariant violations the baseline did not have. Python's `trajectory_diff` is the same algorithm,
 * pinned by spec/conformance/diff.
 *
 * ```ts
 * const d = trajectoryDiff(imported, candidate);
 * d.steps.filter((s) => s.op !== "same");   // [{ op: "changed", tool: "issue_refund", args: [...] }]
 * ```
 */
import { deepEqual, stableJson, summarize, type ToolCallEvent, type Trajectory } from "@viewportai/core";
import { violations as findViolations, type Invariant } from "../invariants/index.js";
import { DEFAULT_PRICES, type PriceTable, roundUsd, trajectoryCost } from "../pricing.js";
import { diffState } from "../world/diff.js";

export const TRAJECTORY_DIFF_SCHEMA_URL = "https://getviewport.com/schemas/evals/trajectory_diff/v1.json";

/** One argument difference, at a world path relative to the arguments (`$.amount`, `$.items[0]`). */
export interface ArgChange {
  op: "add" | "remove" | "replace";
  path: string;
  before?: unknown;
  after?: unknown;
}

/** One aligned step of the tool sequence. Indexes are into each trajectory's `events`. */
export interface DiffStep {
  op: "same" | "changed" | "added" | "removed";
  tool: string;
  baseline?: number;
  candidate?: number;
  /** The baseline call's arguments (`same`, `changed` and `removed`), so a viewer shows them without the trajectory. */
  baseline_args?: unknown;
  /** `changed` only. */
  args?: ArgChange[];
}

/** A measure on both sides; `null` when a side cannot be known (a model call without usage, an unpriced model). */
export interface Delta {
  baseline: number | null;
  candidate: number | null;
  /** `candidate - baseline`, or null when either side is null. */
  delta: number | null;
}

export interface TrajectoryDiff {
  $schema: typeof TRAJECTORY_DIFF_SCHEMA_URL;
  baseline?: { source?: string; trajectory?: string };
  steps: DiffStep[];
  /** `baseline` and `candidate` are present only when the outputs differ. */
  output: { same: boolean; baseline?: unknown; candidate?: unknown };
  deltas: { model_calls: Delta; tokens: Delta; cost_usd: Delta; latency_ms: Delta };
  /** Present when invariants were given: violations in the candidate beyond the baseline's count per invariant. */
  violations?: Array<{ invariant: string; event: number; message: string }>;
}

export interface TrajectoryDiffOptions {
  /** Prices for model calls without `usage.cost_usd`. Default: the bundled table. */
  prices?: PriceTable;
  /** Report the candidate's new violations of these. */
  invariants?: Invariant | readonly Invariant[];
  /**
   * Where the baseline came from, written as `baseline.source`: a fixture path, a file. Default: `imported:<vendor>:<trace
   * id>` for an imported trajectory.
   */
  source?: string;
}

interface Call {
  index: number;
  name: string;
  args: unknown;
}

function calls(t: Trajectory): Call[] {
  const out: Call[] = [];
  t.events.forEach((e, index) => {
    if (e.type === "tool_call")
      out.push({ index, name: (e as ToolCallEvent).tool_name, args: (e as ToolCallEvent).args });
  });
  return out;
}

const argsOf = (v: unknown): unknown => (v === undefined ? null : v);

/**
 * The alignment. `best[i][j]` is the best `[matches, exact]` for `a[i:]` against `b[j:]`: most aligned names, then
 * most aligned calls whose arguments are equal. Walking forward, a step aligns when that keeps the best score,
 * else removes `a[i]` when that does, else adds `b[j]`: so on a tie a match comes first, and a removal comes before
 * an addition.
 */
function align(a: readonly Call[], b: readonly Call[]): DiffStep[] {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const len = new Int32Array((n + 1) * width);
  const exact = new Int32Array((n + 1) * width);
  const eq = (i: number, j: number) => deepEqual(argsOf((a[i] as Call).args), argsOf((b[j] as Call).args));
  const better = (l1: number, e1: number, l2: number, e2: number) => l1 > l2 || (l1 === l2 && e1 > e2);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      let l = len[(i + 1) * width + j] as number;
      let e = exact[(i + 1) * width + j] as number;
      const l2 = len[i * width + j + 1] as number;
      const e2 = exact[i * width + j + 1] as number;
      if (better(l2, e2, l, e)) [l, e] = [l2, e2];
      if ((a[i] as Call).name === (b[j] as Call).name) {
        const l3 = 1 + (len[(i + 1) * width + j + 1] as number);
        const e3 = (eq(i, j) ? 1 : 0) + (exact[(i + 1) * width + j + 1] as number);
        if (better(l3, e3, l, e)) [l, e] = [l3, e3];
      }
      len[i * width + j] = l;
      exact[i * width + j] = e;
    }
  }
  const steps: DiffStep[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const here = i * width + j;
    if (i < n && j < m && (a[i] as Call).name === (b[j] as Call).name) {
      const same = eq(i, j);
      const next = (i + 1) * width + j + 1;
      if (len[here] === 1 + (len[next] as number) && exact[here] === (same ? 1 : 0) + (exact[next] as number)) {
        const x = a[i] as Call;
        const y = b[j] as Call;
        steps.push(
          same
            ? { op: "same", tool: x.name, baseline: x.index, candidate: y.index, baseline_args: argsOf(x.args) }
            : {
                op: "changed",
                tool: x.name,
                baseline: x.index,
                candidate: y.index,
                baseline_args: argsOf(x.args),
                args: diffState(argsOf(x.args), argsOf(y.args)) as ArgChange[],
              },
        );
        i++;
        j++;
        continue;
      }
    }
    const down = (i + 1) * width + j;
    if (i < n && (j === m || (len[here] === len[down] && exact[here] === exact[down]))) {
      const x = a[i] as Call;
      steps.push({ op: "removed", tool: x.name, baseline: x.index, baseline_args: argsOf(x.args) });
      i++;
    } else {
      const y = b[j] as Call;
      steps.push({ op: "added", tool: y.name, candidate: y.index });
      j++;
    }
  }
  return steps;
}

const delta = (baseline: number | null, candidate: number | null, round: (x: number) => number): Delta => ({
  baseline,
  candidate,
  delta: baseline === null || candidate === null ? null : round(candidate - baseline),
});

/** Total tokens, or null when some model call reports no usage. */
function tokens(t: Trajectory): number | null {
  const s = summarize(t);
  const known = t.events.every(
    (e) =>
      e.type !== "model_call" ||
      (e.usage !== undefined && (e.usage.input_tokens !== undefined || e.usage.output_tokens !== undefined)),
  );
  return known ? s.tokens : null;
}

function cost(t: Trajectory, prices: PriceTable): number | null {
  const c = trajectoryCost(t, prices);
  return c.unpriced.length ? null : c.usd;
}

function latency(t: Trajectory): number | null {
  const l = summarize(t).latency_ms;
  return l === undefined ? null : l;
}

/** `imported:<vendor>:<trace id>` for a trajectory `viewport-evals import` wrote, else undefined. */
export function importedLabel(t: Trajectory): string | undefined {
  const a = t.attributes ?? {};
  const vendor = a["viewport.evals.import.source"];
  const id = a["viewport.evals.import.trace_id"];
  return typeof vendor === "string" && typeof id === "string" ? `imported:${vendor}:${id}` : undefined;
}

const identity = (x: number) => x;
/** Half up to microseconds, as core rounds durations. */
const roundMs = (x: number) => Math.floor(x * 1000 + 0.5) / 1000;

/** Diff a baseline trajectory against a candidate. */
export function trajectoryDiff(
  baseline: Trajectory,
  candidate: Trajectory,
  options: TrajectoryDiffOptions = {},
): TrajectoryDiff {
  const prices = options.prices ?? DEFAULT_PRICES;
  const same = deepEqual(argsOf(baseline.output), argsOf(candidate.output));
  const out: TrajectoryDiff = {
    $schema: TRAJECTORY_DIFF_SCHEMA_URL,
    steps: align(calls(baseline), calls(candidate)),
    output: same
      ? { same: true }
      : { same: false, baseline: argsOf(baseline.output), candidate: argsOf(candidate.output) },
    deltas: {
      model_calls: delta(
        baseline.events.filter((e) => e.type === "model_call").length,
        candidate.events.filter((e) => e.type === "model_call").length,
        identity,
      ),
      tokens: delta(tokens(baseline), tokens(candidate), identity),
      cost_usd: delta(cost(baseline, prices), cost(candidate, prices), roundUsd),
      latency_ms: delta(latency(baseline), latency(candidate), roundMs),
    },
  };
  const ref: { source?: string; trajectory?: string } = {};
  const source = options.source ?? importedLabel(baseline);
  if (source !== undefined) ref.source = source;
  if (typeof baseline.id === "string") ref.trajectory = baseline.id;
  if (Object.keys(ref).length) out.baseline = ref;
  if (options.invariants !== undefined) {
    const before = new Map<string, number>();
    for (const v of findViolations(options.invariants, baseline))
      before.set(v.invariant, (before.get(v.invariant) ?? 0) + 1);
    out.violations = [];
    for (const v of findViolations(options.invariants, candidate)) {
      const left = before.get(v.invariant) ?? 0;
      if (left > 0) before.set(v.invariant, left - 1);
      else out.violations.push({ invariant: v.invariant, event: v.index, message: v.message });
    }
  }
  return out;
}

/** Whether nothing in the diff changed: every step `same`, the same output, no new violations. */
export const unchanged = (d: TrajectoryDiff): boolean =>
  d.steps.every((s) => s.op === "same") && d.output.same && (d.violations?.length ?? 0) === 0;

const show = (v: unknown): string => (v === undefined ? "undefined" : stableJson(v));
const signed = (n: number): string => (n > 0 ? `+${stableJson(n)}` : stableJson(n));

/** The diff as text, one line per step and measure. The same text in both languages. */
export function formatDiff(d: TrajectoryDiff): string {
  const count = (op: DiffStep["op"]) => d.steps.filter((s) => s.op === op).length;
  const lines = [
    `tools: ${count("same")} same, ${count("changed")} changed, ${count("added")} added, ${count("removed")} removed`,
  ];
  const mark = { same: "=", changed: "~", added: "+", removed: "-" } as const;
  for (const s of d.steps) {
    lines.push(`  ${mark[s.op]} ${s.tool}`);
    for (const a of s.args ?? []) {
      if (a.op === "replace") lines.push(`      ${a.path}: ${show(a.before)} -> ${show(a.after)}`);
      else if (a.op === "add") lines.push(`      ${a.path}: + ${show(a.after)}`);
      else lines.push(`      ${a.path}: - ${show(a.before)}`);
    }
  }
  if (d.output.same) lines.push("output: same");
  else lines.push("output: changed", `  - ${show(d.output.baseline)}`, `  + ${show(d.output.candidate)}`);
  for (const key of ["model_calls", "tokens", "cost_usd", "latency_ms"] as const) {
    const x = d.deltas[key];
    const side = (v: number | null) => (v === null ? "?" : stableJson(v));
    const change = x.delta === null ? "unknown" : signed(x.delta);
    lines.push(`${key}: ${side(x.baseline)} -> ${side(x.candidate)} (${change})`);
  }
  if (d.violations !== undefined) {
    lines.push(`violations: ${d.violations.length} new`);
    for (const v of d.violations) lines.push(`  ${v.invariant}: ${v.message}`);
  }
  return `${lines.join("\n")}\n`;
}
