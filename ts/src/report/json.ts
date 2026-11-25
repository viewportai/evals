/**
 * The JSON reporter: one `evals/report/v1` document.
 *
 * Contract (Python writes the same bytes for the same run, except the fields marked *):
 * - The `Report` returned by `runCases`, with every `verdicts[].runs[].trajectory` removed (fixtures hold those).
 * - Keys: `$schema`, `tool`* `{ package, version, language }`, `mode`, `counts` (all six statuses, zeros included),
 *   `ok`, `recorded`, `verdicts`, `duration_ms`*. Each verdict: `id`, `file` (as loaded, `/` separators),
 *   `description?`, `tags`, `status`, `mode`, `passes`, `required`, `total`, `runs`, `error?` `{ code, message }`,
 *   `reason?`, `duration_ms`*. Each run: `passed`, `retries`, `recorded`, `assertions`, `stats`
 *   `{ tools, model_calls, tokens, cost_usd (number or null), latency_ms }`.
 * - Absent optional fields are omitted, never `null` (except `stats.cost_usd`).
 * - Serialized with core `stableJson(value, { indent: 2 })` (keys sorted by code point, ECMAScript numbers) plus a
 *   trailing newline.
 * - Verdicts are in case load order (files sorted, then position in file), not completion order.
 */
import { stableJson } from "@viewportai/core";
import type { Report } from "../run/runner.js";
import { emit, stripTrajectories } from "./format.js";
import type { Reporter, ReporterOptions } from "./types.js";

/** The report as plain JSON-safe data. */
export const reportData = (report: Report): Report => ({ ...report, verdicts: report.verdicts.map(stripTrajectories) });

/** The exact text the JSON reporter writes. */
export const formatJsonReport = (report: Report): string => `${stableJson(reportData(report), { indent: 2 })}\n`;

export function jsonReporter(options: ReporterOptions = {}): Reporter {
  return { name: "json", onRunEnd: (report) => emit(formatJsonReport(report), options) };
}
