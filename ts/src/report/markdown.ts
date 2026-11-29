/** Markdown sized for a pull request comment (GitHub caps comments at 65,536 characters). */
import { flakeLine, modelsMarkdown } from "../matrix.js";
import type { Report, Verdict } from "../run/runner.js";
import {
  countsText,
  emit,
  failedRuns,
  headline,
  LABELS,
  mdCode,
  recordedText,
  runsText,
  seconds,
  statsLine,
} from "./format.js";
import type { Reporter, ReporterOptions } from "./types.js";

export const MARKDOWN_LIMIT = 60_000;

/**
 * Model output, tool results, error messages, case ids and file names reach PR comments and `$GITHUB_STEP_SUMMARY`,
 * so none of it may become HTML, a link, a mention or an issue reference: each sits in a code span (`mdCode`), where
 * GitHub renders nothing. The `<summary>` line is an HTML block, where Markdown does not apply, so there the value is
 * HTML-escaped inside a `<code>` element. Python's markdown reporter is byte-identical.
 */
const html = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const htmlCode = (s: string): string => `<code>${html(s.replace(/\r\n|\r|\n/g, " "))}</code>`;

function caseDetails(v: Verdict): string {
  const lines = [
    `<details><summary>${LABELS[v.status]} ${htmlCode(v.id)}${v.file ? ` in ${htmlCode(v.file)}` : ""}</summary>`,
    "",
  ];
  if (v.error) lines.push(`- ${mdCode(v.error.code)}: ${mdCode(v.error.message)}`);
  for (const r of failedRuns(v)) {
    if (v.total > 1) lines.push(`- run ${r.index} of ${v.total}`);
    const pad = v.total > 1 ? "  " : "";
    for (const a of r.failed) lines.push(`${pad}- ${mdCode(a.name)}: ${mdCode(a.message)}`);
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
      `| ${LABELS[v.status]} | ${mdCode(v.model !== undefined ? `${v.id} [${v.model}]` : v.id, true)} | ${runsText(v) || "1"} | ${mdCode([headline(v), flakeLine(v)].filter(Boolean).join("; "), true)} |`,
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
