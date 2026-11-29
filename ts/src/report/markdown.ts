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

/**
 * Model output, tool results and error messages reach PR comments and `$GITHUB_STEP_SUMMARY`, so none of it may
 * become HTML or a link: `html` escapes `&`, `<` and `>`; `prose` also escapes backslashes and the link brackets
 * `[`, `]`, `(` and `)`; `cell` also keeps a table row on one line. Python's markdown reporter is byte-identical.
 */
const html = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const prose = (s: string): string => html(s.replace(/\\/g, "\\\\")).replace(/[[\]()]/g, "\\$&");
const cell = (s: string): string => prose(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
/** A code span; a backtick inside becomes `'`, so the span cannot end early. Markdown never renders HTML in one. */
const code = (s: string): string => `\`${s.replace(/`/g, "'")}\``;
/** A code span in a table cell: `|` escaped (GitHub reads `\|` as a pipe in a span too), one line. */
const codeCell = (s: string): string => code(s.replace(/\|/g, "\\|").replace(/\r?\n/g, " "));

function caseDetails(v: Verdict): string {
  const lines = [
    // The summary line is an HTML block, where a code span is not markdown: escape what it holds.
    `<details><summary>${LABELS[v.status]} ${code(html(v.id))}${v.file ? ` in ${code(html(v.file))}` : ""}</summary>`,
    "",
  ];
  if (v.error) lines.push(`- ${code(v.error.code)}: ${prose(v.error.message)}`);
  for (const r of failedRuns(v)) {
    if (v.total > 1) lines.push(`- run ${r.index} of ${v.total}`);
    const pad = v.total > 1 ? "  " : "";
    for (const a of r.failed) lines.push(`${pad}- ${code(a.name)}: ${prose(a.message)}`);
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
      `| ${LABELS[v.status]} | ${codeCell(v.model !== undefined ? `${v.id} [${v.model}]` : v.id)} | ${runsText(v) || "1"} | ${cell([headline(v), flakeLine(v)].filter(Boolean).join("; "))} |`,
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
