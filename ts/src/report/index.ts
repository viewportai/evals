/**
 * Reporters: `pretty` (default), `json` (`evals/report/v1`), `junit`, `markdown` and `github`, plus the score
 * exporters `langfuse`, `braintrust`, `langsmith`, `phoenix` and `otel`. Pick them by name
 * with an optional output path, `json=report.json`, or implement `Reporter` yourself.
 */
import { ConfigError } from "../errors.js";
import { didYouMean } from "../util.js";
import { EXPORTERS, type ExporterOptions } from "./exporters/index.js";
import { githubReporter } from "./github.js";
import { jsonReporter } from "./json.js";
import { junitReporter } from "./junit.js";
import { markdownReporter } from "./markdown.js";
import { prettyReporter } from "./pretty.js";
import type { Reporter } from "./types.js";

export {
  braintrustReporter,
  caseScores,
  EXPORTERS,
  type ExporterOptions,
  langfuseReporter,
  langsmithReporter,
  otelReporter,
  phoenixReporter,
  type Score,
  uuidOf,
} from "./exporters/index.js";
export { countsText, statsLine } from "./format.js";
export { annotation, caseLine, escapeData, escapeProperty, githubReporter } from "./github.js";
export { formatJsonReport, jsonReporter, reportData } from "./json.js";
export { formatJunit, junitReporter } from "./junit.js";
export { formatMarkdown, MARKDOWN_LIMIT, markdownReporter } from "./markdown.js";
export { noteLines, type PrettyOptions, prettyReporter, summaryLines, useColor, verdictLines } from "./pretty.js";
export type { Reporter, ReporterOptions, RunStartInfo, Writer } from "./types.js";

export const REPORTERS: Readonly<Record<string, (options: ExporterOptions) => Reporter>> = {
  pretty: prettyReporter,
  json: jsonReporter,
  junit: junitReporter,
  markdown: markdownReporter,
  github: githubReporter,
  ...EXPORTERS,
};

/** `"json=out/report.json"` -> the JSON reporter writing that file. Relative paths resolve against the working directory. */
export function reporterFor(spec: string, options: ExporterOptions = {}): Reporter {
  const eq = spec.indexOf("=");
  const name = (eq < 0 ? spec : spec.slice(0, eq)).trim();
  const path = eq < 0 ? undefined : spec.slice(eq + 1).trim();
  const make = REPORTERS[name];
  if (!make) {
    const hint = didYouMean(name, Object.keys(REPORTERS));
    throw new ConfigError(
      "evals.config_invalid",
      `unknown reporter "${name}"; built in: ${Object.keys(REPORTERS).join(", ")}${hint ? `. Did you mean "${hint}"?` : ""}`,
    );
  }
  return make(path ? { ...options, path } : options);
}

/** Fan one run out to several reporters, in order. */
export function combineReporters(reporters: readonly Reporter[]): Required<Reporter> {
  return {
    name: reporters.map((r) => r.name).join("+"),
    async onRunStart(info) {
      for (const r of reporters) await r.onRunStart?.(info);
    },
    async onCaseDone(v) {
      for (const r of reporters) await r.onCaseDone?.(v);
    },
    async onRunEnd(report) {
      for (const r of reporters) await r.onRunEnd?.(report);
    },
    onCaseStart(c) {
      for (const r of reporters) r.onCaseStart?.(c);
    },
    onAttemptStart(c, attempt, header) {
      for (const r of reporters) r.onAttemptStart?.(c, attempt, header);
    },
    onEvent(c, attempt, event) {
      for (const r of reporters) r.onEvent?.(c, attempt, event);
    },
    onWorlds(c, attempt, worlds) {
      for (const r of reporters) r.onWorlds?.(c, attempt, worlds);
    },
  };
}
