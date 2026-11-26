/** Markdown sized for a pull request comment (GitHub caps comments at 65,536 characters). */
import { flakeLine, modelsMarkdown } from "../matrix.js";
import type { Report, Verdict } from "../run/runner.js";
import {
  countsText,
  emit,
  failedRuns,
  headline,
  LABELS,
  recordedText,
  runsText,
  seconds,
  statsLine,
} from "./format.js";
import type { Reporter, ReporterOptions } from "./types.js";

export const MARKDOWN_LIMIT = 60_000;

const cell = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const code = (s: string): string => `\`${s.replace(/`/g, "'")}\``;

function caseDetails(v: Verdict): string {
  const lines = [
    `<details><summary>${LABELS[v.status]} ${code(v.id)}${v.file ? ` in ${code(v.file)}` : ""}</summary>`,
    "",
  ];
  if (v.error) lines.push(`- ${code(v.error.code)}: ${v.error.message}`);
  for (const r of failedRuns(v)) {
    if (v.total > 1) lines.push(`- run ${r.index} of ${v.total}`);
    const pad = v.total > 1 ? "  " : "";
    for (const a of r.failed) lines.push(`${pad}- ${code(a.name)}: ${a.message}`);
    lines.push(`${pad}- ${statsLine(r.run.stats)}`);
  }
  lines.push("", "</details>");
  return lines.join("\n");
}

export function formatMarkdown(report: Report, limit = MARKDOWN_LIMIT): string {
  const bad = report.verdicts.filter((v) => v.status === "fail" || v.status === "error" || v.status === "xpass");
  const head = [
    `### Viewport Evals: ${countsText(report.counts)} (${report.mode}) in ${seconds(report.duration_ms)}`,
    "",
    "",
  ];
  const rec = recordedText(report);
  if (rec) head.splice(2, 0, `> ${rec}`, "");
  if (report.models?.length) head.splice(head.length - 1, 0, ...modelsMarkdown(report.models), "");
  if (report.flakes)
    head.splice(head.length - 1, 0, `Flaky: ${report.flakes.flaky}, regressed: ${report.flakes.regressed}`, "");
  if (!bad.length) return `${head.join("\n")}${report.verdicts.length ? "All cases passed.\n" : "No cases ran.\n"}`;
  const table = ["| Status | Case | Runs | Why |", "|---|---|---|---|"];
  for (const v of bad)
    table.push(
      `| ${LABELS[v.status]} | ${code(cell(v.model !== undefined ? `${v.id} [${v.model}]` : v.id))} | ${runsText(v) || "1"} | ${cell([headline(v), flakeLine(v)].filter(Boolean).join("; "))} |`,
    );
  let text = `${head.join("\n")}${table.join("\n")}\n`;
  const note = (n: number) => `\n_${n} more case${n === 1 ? "" : "s"} not shown: see the full report._\n`;
  for (const [i, v] of bad.entries()) {
    const block = `\n${caseDetails(v)}\n`;
    if (text.length + block.length + note(bad.length).length > limit) return text + note(bad.length - i);
    text += block;
  }
  return text;
}

export function markdownReporter(options: ReporterOptions = {}): Reporter {
  return { name: "markdown", onRunEnd: (report) => emit(formatMarkdown(report), options) };
}
