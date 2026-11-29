/** Shared text helpers for reporters. Python's reporters print the same strings. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AssertionResult } from "../expect/result.js";
import { sequence, usd } from "../messages.js";
import type { Report, RunResult, RunStats, Status, Verdict } from "../run/runner.js";
import type { ReporterOptions, Writer } from "./types.js";

export const LABELS: Readonly<Record<Status, string>> = {
  pass: "PASS",
  fail: "FAIL",
  error: "ERROR",
  skip: "SKIP",
  xfail: "XFAIL",
  xpass: "XPASS",
};

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** `tools: a > b | 3 model calls | 955 tokens | $0.0041`. */
export function statsLine(s: RunStats): string {
  const cost = s.cost_usd === null ? "unpriced" : usd(s.cost_usd);
  return `tools: ${sequence(s.tools)} | ${plural(s.model_calls, "model call")} | ${plural(s.tokens, "token")} | ${cost}`;
}

/** `0.04s`. */
export const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

/** `12ms` for a case. */
export const millis = (ms: number | undefined): string => `${Math.round(ms ?? 0)}ms`;

const COUNT_WORDS: ReadonlyArray<[Status, string, string]> = [
  ["pass", "passed", "passed"],
  ["fail", "failed", "failed"],
  ["error", "error", "errors"],
  ["skip", "skipped", "skipped"],
  ["xfail", "xfailed", "xfailed"],
  ["xpass", "xpassed", "xpassed"],
];

/** `3 passed, 1 failed, 1 error`, or `no cases`. */
export function countsText(counts: Readonly<Record<Status, number>>): string {
  const parts = COUNT_WORDS.filter(([k]) => counts[k] > 0).map(
    ([k, one, many]) => `${counts[k]} ${counts[k] === 1 ? one : many}`,
  );
  return parts.length ? parts.join(", ") : "no cases";
}

/** `3/5 passed (need 4)` for repeated cases; empty for a single run. */
export function runsText(v: Verdict): string {
  return v.total > 1 && v.status !== "skip" && v.status !== "error"
    ? `${v.passes}/${v.total} passed (need ${v.required})`
    : "";
}

/**
 * `recorded 2 runs: this called real models and spent tokens`, then `replay blocked 1 live connection` when strict
 * replay refused any; undefined when neither happened.
 */
export const recordedText = (r: Report): string | undefined => {
  const parts: string[] = [];
  if (r.recorded > 0) parts.push(`recorded ${plural(r.recorded, "run")}: this called real models and spent tokens`);
  if ((r.blocked ?? 0) > 0) parts.push(`replay blocked ${plural(r.blocked, "live connection")}`);
  return parts.length ? parts.join("; ") : undefined;
};

export interface FailedRun {
  /** 1-based. */
  index: number;
  run: RunResult;
  failed: AssertionResult[];
}

/** The runs worth showing for a non-passing verdict, with their failed assertions. */
export function failedRuns(v: Verdict, limit = 3): FailedRun[] {
  return v.runs
    .map((run, i) => ({ index: i + 1, run, failed: run.assertions.filter((a) => !a.passed) }))
    .filter((r) => !r.run.passed)
    .slice(0, limit);
}

/** One line describing why a verdict did not pass. */
export function headline(v: Verdict): string {
  if (v.error) return `${v.error.code}: ${v.error.message}`;
  if (v.status === "xpass") return `passed, but marked xfail${v.reason ? `: ${v.reason}` : ""}`;
  const first = failedRuns(v, 1)[0]?.failed[0];
  if (first) return `${first.name}: ${first.message}`;
  return v.reason ?? "";
}

/** The verdict as JSON-safe data (run trajectories dropped). */
export function stripTrajectories<T extends { runs: RunResult[] }>(v: T): T {
  return { ...v, runs: v.runs.map(({ trajectory: _t, ...r }) => r) };
}

/** Write to `path` (creating directories) or to the writer. */
export function emit(text: string, options: ReporterOptions): void {
  if (options.path !== undefined) {
    mkdirSync(dirname(options.path), { recursive: true });
    writeFileSync(options.path, text);
  } else (options.out ?? (process.stdout as Writer)).write(text);
}

/**
 * Untrusted text as one Markdown code span: newlines become spaces, and the fence is one backtick longer than the
 * longest backtick run inside (padded with a space when the text starts or ends with a backtick, or with a space at
 * both ends), so the span cannot end early. GitHub renders nothing inside a code span: no HTML, no autolinked URL or
 * `www.`, no `@user` or `@org/team` mention, no `#123` issue reference. In a table cell pass `cell`, which escapes `|`
 * (GitHub reads `\|` as a pipe inside a span too). Empty text gives "". Python's `md_code` is byte-identical.
 */
export function mdCode(s: string, cell = false): string {
  let text = s.replace(/\r\n|\r|\n/g, " ");
  if (cell) text = text.replace(/\|/g, "\\|");
  if (text === "") return "";
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(longest + 1);
  const pad =
    text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "")
      ? " "
      : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}
