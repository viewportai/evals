/** The `results` reporter: a `ResultsWriter` behind the reporter interface, on by default outside CI. */
import { isCi } from "../../run/runner.js";
import type { Reporter } from "../types.js";
import { ResultsWriter, type ResultsWriterOptions } from "./writer.js";

export interface ResultsReporter extends Required<Pick<Reporter, "name" | "onRunStart" | "onCaseDone" | "onRunEnd">> {
  readonly writer: ResultsWriter;
  onCaseStart: NonNullable<Reporter["onCaseStart"]>;
  onAttemptStart: NonNullable<Reporter["onAttemptStart"]>;
  onEvent: NonNullable<Reporter["onEvent"]>;
  onWorlds: NonNullable<Reporter["onWorlds"]>;
}

/** Stream a run into the results directory the viewer reads (`viewport-evals ui`, Console). */
export function resultsReporter(options: ResultsWriterOptions): ResultsReporter {
  const writer = new ResultsWriter(options);
  return {
    name: "results",
    writer,
    onRunStart: (info) => writer.start(info),
    onCaseStart: (c) => writer.caseStart(c),
    onAttemptStart: (c, n, header) => writer.attemptStart(c, n, header),
    onEvent: (c, n, event) => writer.event(c, n, event),
    onWorlds: (c, n, states) => writer.worlds(c, n, states),
    onCaseDone: (v) => writer.caseDone(v),
    onRunEnd: (report) => writer.end(report),
  };
}

/**
 * Whether a run writes the results directory: an explicit flag (`--results` / `--no-results`) wins, else on locally
 * and off under `CI` (a CI job that wants the viewer passes `--results` and uploads the dir as an artifact).
 */
export function resultsEnabled(
  flag: boolean | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return flag ?? !isCi(env);
}
