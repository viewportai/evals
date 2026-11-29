/**
 * The default terminal reporter.
 *
 * ```
 * PASS refund-happy-path  3ms
 * FAIL refund-over-limit  12ms
 *   x tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5
 *     tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041
 *
 * 1 passed, 1 failed (replay) in 0.04s
 * ```
 *
 * Color only when the output is a TTY and `NO_COLOR` is unset (or `FORCE_COLOR` is set).
 */
import { flakeLine, modelsTable } from "../matrix.js";
import type { Report, Status, Verdict } from "../run/runner.js";
import { countsText, failedRuns, LABELS, millis, recordedText, runsText, seconds, statsLine } from "./format.js";
import type { Reporter, ReporterOptions, Writer } from "./types.js";

export interface PrettyOptions extends ReporterOptions {
  /** Force color on or off. Default: detected from the writer and environment. */
  color?: boolean;
}

const CODES = { red: 31, green: 32, yellow: 33, dim: 2, bold: 1 } as const;
type Style = keyof typeof CODES;

const STATUS_STYLE: Readonly<Record<Status, Style>> = {
  pass: "green",
  fail: "red",
  error: "red",
  skip: "yellow",
  xfail: "yellow",
  xpass: "red",
};

export function useColor(out: Writer, env: Readonly<Record<string, string | undefined>>): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") return true;
  return out.isTTY === true;
}

/** The lines printed for one verdict (without color). */
export function verdictLines(v: Verdict, paint: (s: string, style: Style) => string = (s) => s): string[] {
  const label = paint(LABELS[v.status], STATUS_STYLE[v.status]);
  const extra = [runsText(v)];
  if (v.status === "error" && v.error) extra.push(`${v.error.code}: ${v.error.message}`);
  else if (v.status === "xpass") extra.push(`passed, but marked xfail${v.reason ? `: ${v.reason}` : ""}`);
  else if ((v.status === "skip" || v.status === "xfail") && v.reason) extra.push(v.reason);
  const flake = flakeLine(v);
  if (flake) extra.push(paint(flake, v.flake?.status === "flaky" ? "yellow" : "red"));
  const name = v.model !== undefined ? `${v.id} [${v.model}]` : v.id;
  const lines = [
    [`${label} ${name}`, ...extra.filter((x) => x !== ""), paint(millis(v.duration_ms), "dim")].join("  "),
  ];
  if (v.status === "fail" || v.status === "xpass") {
    const runs = failedRuns(v);
    for (const r of runs) {
      const indent = v.total > 1 ? "    " : "  ";
      if (v.total > 1) lines.push(`  run ${r.index} of ${v.total}:`);
      for (const a of r.failed) lines.push(`${indent}${paint("x", "red")} ${a.name}: ${a.message}`);
      lines.push(`${indent}  ${paint(statsLine(r.run.stats), "dim")}`);
    }
    const hidden = v.runs.filter((r) => !r.passed).length - runs.length;
    if (hidden > 0) lines.push(`  ... ${hidden} more failed run${hidden === 1 ? "" : "s"}`);
  }
  for (const [name, note] of noteLines(v)) lines.push(`  ${paint("note", "yellow")} ${name}: ${note}`);
  return lines;
}

/** Each assertion note of a verdict (an invariant whose `each` matched nothing), once per name and note, in run order. */
export function noteLines(v: Verdict): [name: string, note: string][] {
  const seen = new Map<string, [string, string]>();
  for (const run of v.runs)
    for (const a of run.assertions)
      if (typeof a.note === "string") seen.set(JSON.stringify([a.name, a.note]), [a.name, a.note]);
  return [...seen.values()];
}

/** The closing lines: the recorded notice and the summary. */
export function summaryLines(report: Report, paint: (s: string, style: Style) => string = (s) => s): string[] {
  const out: string[] = [""];
  if (report.models?.length) out.push(...modelsTable(report.models), "");
  if (report.flakes) out.push(`flaky: ${report.flakes.flaky}, regressed: ${report.flakes.regressed}`);
  const rec = recordedText(report);
  if (rec) out.push(paint(rec, "yellow"));
  out.push(
    paint(
      `${countsText(report.counts)} (${report.mode}) in ${seconds(report.duration_ms)}`,
      report.ok ? "bold" : "red",
    ),
  );
  return out;
}

export function prettyReporter(options: PrettyOptions = {}): Reporter {
  const out = options.out ?? (process.stdout as Writer);
  const color = options.color ?? useColor(out, options.env ?? process.env);
  const paint = (s: string, style: Style): string => (color ? `\x1b[${CODES[style]}m${s}\x1b[0m` : s);
  return {
    name: "pretty",
    onCaseDone(v) {
      out.write(`${verdictLines(v, paint).join("\n")}\n`);
    },
    onRunEnd(report) {
      out.write(`${summaryLines(report, paint).join("\n")}\n`);
    },
  };
}
