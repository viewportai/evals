import { relative } from "node:path";
import { PRODUCT_NAME, VERSION } from "../meta.js";
import { trajectoryCost, type PriceTable } from "../pricing.js";
import type { CaseResult, RunAttempt, RunSummary } from "../runner.js";
import { modelCalls, toolCalls, totalLatencyMs, type Trajectory } from "../trajectory.js";

export type ReporterName = "pretty" | "json" | "junit" | "markdown";
export const REPORTERS: readonly ReporterName[] = ["pretty", "json", "junit", "markdown"];

export interface ReportOptions {
  cwd?: string;
  prices: PriceTable;
  color?: boolean;
}

export interface TrajectoryStats {
  tools: string[];
  model_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  latency_ms: number;
}

export function trajectoryStats(t: Trajectory, prices: PriceTable): TrajectoryStats {
  const calls = modelCalls(t);
  const cost = trajectoryCost(t, prices);
  return {
    tools: toolCalls(t).map((c) => c.name),
    model_calls: calls.length,
    input_tokens: calls.reduce((s, c) => s + c.input_tokens, 0),
    output_tokens: calls.reduce((s, c) => s + c.output_tokens, 0),
    cost_usd: cost.unpriced.length ? null : Number(cost.usd.toFixed(6)),
    latency_ms: Math.round(totalLatencyMs(t)),
  };
}

const rel = (file: string, cwd?: string) => relative(cwd ?? process.cwd(), file) || file;

function failedRuns(r: CaseResult): RunAttempt[] {
  return r.runs.filter((x) => !x.pass);
}

function runsLabel(r: CaseResult): string {
  if (r.total <= 1 && r.required <= 1) return "";
  return ` (${r.passed}/${r.runs.length} passed, need ${r.required}${r.runs.length < r.total ? `, stopped early of ${r.total}` : ""})`;
}

// ---------- pretty ----------

function colors(enabled: boolean) {
  const wrap = (code: number) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { green: wrap(32), red: wrap(31), yellow: wrap(33), dim: wrap(2), bold: wrap(1) };
}

export function prettyCaseLine(r: CaseResult, opts: ReportOptions): string {
  const c = colors(opts.color ?? false);
  const label = { pass: c.green("PASS"), fail: c.red("FAIL"), skip: c.yellow("SKIP"), error: c.red("ERR ") }[r.status];
  const lines = [`${label} ${r.id}${c.dim(runsLabel(r))} ${c.dim(`${r.durationMs}ms`)}`];
  if (r.status === "skip" && r.message) lines.push(c.dim(`     skipped: ${r.message}`));
  if (r.status === "error") lines.push(c.red(`     ${r.message ?? "error"}`));
  if (r.status === "fail") {
    for (const run of failedRuns(r).slice(0, 3)) {
      const prefix = r.runs.length > 1 ? `run ${run.index + 1}: ` : "";
      for (const a of run.assertions.filter((x) => !x.pass)) lines.push(c.red(`     ${prefix}${a.name}: ${a.message}`));
      const s = trajectoryStats(run.trajectory, opts.prices);
      lines.push(c.dim(`     ${prefix}tools: ${s.tools.join(" > ") || "(none)"} | model calls: ${s.model_calls} | tokens: ${s.input_tokens + s.output_tokens}`));
    }
  }
  return lines.join("\n");
}

export function prettySummary(s: RunSummary, opts: ReportOptions): string {
  const c = colors(opts.color ?? false);
  const { pass, fail, skip, error } = s.counts;
  const parts = [c.green(`${pass} passed`)];
  if (fail) parts.push(c.red(`${fail} failed`));
  if (error) parts.push(c.red(`${error} errored`));
  if (skip) parts.push(c.yellow(`${skip} skipped`));
  return `\n${c.bold(PRODUCT_NAME)} ${c.dim(`(${s.mode})`)}  ${parts.join(", ")}  ${c.dim(`${s.results.length} case${s.results.length === 1 ? "" : "s"} in ${s.durationMs}ms`)}`;
}

export function renderPretty(s: RunSummary, opts: ReportOptions): string {
  return [...s.results.map((r) => prettyCaseLine(r, opts)), prettySummary(s, opts)].join("\n") + "\n";
}

// ---------- json ----------

export function renderJson(s: RunSummary, opts: ReportOptions): string {
  return (
    JSON.stringify(
      {
        tool: PRODUCT_NAME,
        version: VERSION,
        mode: s.mode,
        ok: s.ok,
        counts: s.counts,
        duration_ms: s.durationMs,
        results: s.results.map((r) => ({
          id: r.id,
          file: rel(r.file, opts.cwd),
          status: r.status,
          tags: r.tags,
          passed: r.passed,
          required: r.required,
          total: r.total,
          duration_ms: r.durationMs,
          ...(r.message ? { message: r.message } : {}),
          runs: r.runs.map((run) => ({
            index: run.index,
            pass: run.pass,
            retries: run.retries,
            stats: trajectoryStats(run.trajectory, opts.prices),
            assertions: run.assertions,
          })),
        })),
      },
      null,
      2,
    ) + "\n"
  );
}

// ---------- junit ----------

const xml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // Strip characters that are invalid in XML 1.0.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");

export function renderJunit(s: RunSummary, opts: ReportOptions): string {
  const byFile = new Map<string, CaseResult[]>();
  for (const r of s.results) {
    const f = rel(r.file, opts.cwd);
    byFile.set(f, [...(byFile.get(f) ?? []), r]);
  }
  const out = [`<?xml version="1.0" encoding="UTF-8"?>`];
  out.push(
    `<testsuites name="${xml(PRODUCT_NAME)}" tests="${s.results.length}" failures="${s.counts.fail}" errors="${s.counts.error}" skipped="${s.counts.skip}" time="${(s.durationMs / 1000).toFixed(3)}">`,
  );
  for (const [file, results] of byFile) {
    const count = (st: string) => results.filter((r) => r.status === st).length;
    const time = results.reduce((t, r) => t + r.durationMs, 0) / 1000;
    out.push(
      `  <testsuite name="${xml(file)}" tests="${results.length}" failures="${count("fail")}" errors="${count("error")}" skipped="${count("skip")}" time="${time.toFixed(3)}">`,
    );
    for (const r of results) {
      out.push(`    <testcase classname="${xml(file)}" name="${xml(r.id)}" time="${(r.durationMs / 1000).toFixed(3)}">`);
      if (r.status === "skip") out.push(`      <skipped${r.message ? ` message="${xml(r.message)}"` : ""}/>`);
      if (r.status === "error") out.push(`      <error message="${xml(r.message ?? "error")}"/>`);
      if (r.status === "fail") {
        const details = failedRuns(r)
          .map((run) =>
            run.assertions
              .filter((a) => !a.pass)
              .map((a) => `run ${run.index + 1}: ${a.name}: ${a.message}`)
              .join("\n"),
          )
          .join("\n");
        const first = failedRuns(r)[0]?.assertions.find((a) => !a.pass);
        const summary = `${r.passed}/${r.runs.length} runs passed, need ${r.required}${first ? `; ${first.name}: ${first.message}` : ""}`;
        out.push(`      <failure message="${xml(summary)}">${xml(details)}</failure>`);
      }
      out.push(`    </testcase>`);
    }
    out.push(`  </testsuite>`);
  }
  out.push(`</testsuites>`);
  return out.join("\n") + "\n";
}

// ---------- markdown ----------

const md = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderMarkdown(s: RunSummary, opts: ReportOptions): string {
  const { pass, fail, skip, error } = s.counts;
  const status = s.ok ? "All cases passed" : `${fail + error} of ${s.results.length} cases failed`;
  const lines = [`### ${PRODUCT_NAME}: ${status}`, ""];
  lines.push(`Mode: \`${s.mode}\` | ${pass} passed | ${fail} failed | ${error} errored | ${skip} skipped | ${(s.durationMs / 1000).toFixed(1)}s`, "");

  let totalCost = 0;
  let costKnown = true;
  let totalTokens = 0;
  for (const r of s.results)
    for (const run of r.runs) {
      const st = trajectoryStats(run.trajectory, opts.prices);
      totalTokens += st.input_tokens + st.output_tokens;
      if (st.cost_usd === null) costKnown = false;
      else totalCost += st.cost_usd;
    }
  lines.push(`Tokens: ${totalTokens.toLocaleString("en-US")}${costKnown ? ` | Cost: $${totalCost.toFixed(4)}` : ""}`, "");

  const problems = s.results.filter((r) => r.status === "fail" || r.status === "error");
  if (problems.length) {
    lines.push("| Case | Status | Runs | First failure |", "| --- | --- | --- | --- |");
    for (const r of problems) {
      const first = failedRuns(r)[0]?.assertions.find((a) => !a.pass);
      const why = r.status === "error" ? (r.message ?? "error") : first ? `${first.name}: ${first.message}` : "";
      lines.push(`| \`${r.id}\` | ${r.status.toUpperCase()} | ${r.passed}/${r.runs.length} (need ${r.required}) | ${md(why)} |`);
    }
    lines.push("");
  }

  const passed = s.results.filter((r) => r.status === "pass");
  if (passed.length) {
    lines.push(`<details><summary>${passed.length} passing case${passed.length === 1 ? "" : "s"}</summary>`, "");
    for (const r of passed) lines.push(`- \`${r.id}\`${runsLabel(r)}`);
    lines.push("", "</details>", "");
  }
  return lines.join("\n");
}

export function render(name: ReporterName, s: RunSummary, opts: ReportOptions): string {
  switch (name) {
    case "pretty":
      return renderPretty(s, opts);
    case "json":
      return renderJson(s, opts);
    case "junit":
      return renderJunit(s, opts);
    case "markdown":
      return renderMarkdown(s, opts);
  }
}
