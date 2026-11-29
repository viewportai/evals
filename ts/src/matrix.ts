/**
 * The model qualification matrix and flake detection (DESIGN 20.8): pure summaries over verdicts, shared by the
 * runner, the reporters and the results writer. Identical rules to python/.../_matrix.py.
 */
import { round4 } from "./expect/result.js";
import { usd } from "./messages.js";
import { mdCode, seconds } from "./report/format.js";

export const STATUSES = ["pass", "fail", "error", "skip", "xfail", "xpass"] as const;
export type MatrixStatus = (typeof STATUSES)[number];

/** `run --repeat N`: a failed case re-run N times. */
export interface Flake {
  status: "flaky" | "regressed";
  /** Re-runs that passed. */
  passes: number;
  reruns: number;
}

/** One model's row in the qualification matrix. */
export interface ModelRow {
  model: string;
  counts: Record<MatrixStatus, number>;
  /** pass / (pass + fail + error), 4 decimals; null when none ran. */
  pass_rate: number | null;
  /** Summed over every run; null when a run could not be priced. */
  cost_usd: number | null;
  /** Mean over every run; null when none ran. */
  latency_ms: number | null;
}

/** What the matrix reads from a verdict (structural, so it works on any verdict shape). */
export interface MatrixVerdict {
  status: MatrixStatus;
  model?: string;
  flake?: Flake;
  runs?: ReadonlyArray<{ stats?: { cost_usd?: number | null; latency_ms: number } }>;
}

const roundMs = (ms: number): number => Math.round(ms * 1000) / 1000;

/** One row per model, in `models` order. */
export function modelSummary(verdicts: readonly MatrixVerdict[], models: readonly string[]): ModelRow[] {
  return models.map((model) => {
    const mine = verdicts.filter((v) => v.model === model);
    const counts = Object.fromEntries(STATUSES.map((s) => [s, mine.filter((v) => v.status === s).length])) as Record<
      MatrixStatus,
      number
    >;
    const judged = counts.pass + counts.fail + counts.error;
    const stats = mine.flatMap((v) => (v.runs ?? []).flatMap((r) => (r.stats ? [r.stats] : [])));
    let cost: number | null = null;
    if (stats.length && stats.every((s) => s.cost_usd !== null && s.cost_usd !== undefined)) {
      cost = 0;
      for (const s of stats) cost += s.cost_usd as number; // in run order, so both languages add the same floats
    }
    let latency: number | null = null;
    if (stats.length) {
      let total = 0;
      for (const s of stats) total += s.latency_ms;
      latency = roundMs(total / stats.length);
    }
    return {
      model,
      counts,
      pass_rate: judged ? round4(counts.pass / judged) : null,
      cost_usd: cost,
      latency_ms: latency,
    };
  });
}

/** A failed case re-run `reruns` times: flaky when any re-run passed, regressed when none did. */
export function classifyFlake(passes: number, reruns: number): Flake {
  return { status: passes > 0 ? "flaky" : "regressed", passes, reruns };
}

export function flakeCounts(verdicts: readonly MatrixVerdict[]): { flaky: number; regressed: number } {
  const s = verdicts.flatMap((v) => (v.flake ? [v.flake.status] : []));
  return { flaky: s.filter((x) => x === "flaky").length, regressed: s.filter((x) => x === "regressed").length };
}

const rate = (r: ModelRow) => (r.pass_rate === null ? "-" : `${(r.pass_rate * 100).toFixed(1)}%`);
const cost = (r: ModelRow) => (r.cost_usd === null ? "-" : usd(r.cost_usd));
const latency = (r: ModelRow) => (r.latency_ms === null ? "-" : seconds(r.latency_ms));

/** The side-by-side table the pretty reporter prints (aligned plain text). */
export function modelsTable(rows: readonly ModelRow[]): string[] {
  const head = ["model", "pass", "fail", "error", "pass rate", "cost", "latency"];
  const body = rows.map((r) => [
    r.model,
    String(r.counts.pass),
    String(r.counts.fail),
    String(r.counts.error),
    rate(r),
    cost(r),
    latency(r),
  ]);
  const widths = head.map((_, i) => Math.max(...[head, ...body].map((row) => (row[i] as string).length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i === 0 ? c.padEnd(widths[i] as number) : c.padStart(widths[i] as number))).join("  ");
  return [line(head), ...body.map(line)];
}

/** The same table as Markdown (the markdown and GitHub reporters). */
export function modelsMarkdown(rows: readonly ModelRow[]): string[] {
  return [
    "| Model | Pass | Fail | Error | Pass rate | Cost | Latency |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...rows.map(
      (r) =>
        `| ${mdCode(r.model, true)} | ${r.counts.pass} | ${r.counts.fail} | ${r.counts.error} | ${rate(r)} | ${cost(r)} | ${latency(r)} |`,
    ),
  ];
}

/** `flaky: 2 of 3 re-runs passed` for a verdict that was re-run, else undefined. */
export function flakeLine(v: MatrixVerdict): string | undefined {
  const f = v.flake;
  return f ? `${f.status}: ${f.passes} of ${f.reruns} re-run${f.reruns === 1 ? "" : "s"} passed` : undefined;
}
