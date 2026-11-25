/** The reporter interface: three hooks, called in order. Every built-in reporter implements only this. */
import type { Mode, Report, Verdict } from "../run/runner.js";

/** Where a reporter writes. `process.stdout` qualifies; so does `{ write: (s) => chunks.push(s) }`. */
export interface Writer {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

export interface RunStartInfo {
  mode: Mode;
  /** Number of cases about to run. */
  cases: number;
  ci: boolean;
}

export interface Reporter {
  readonly name: string;
  onRunStart?(info: RunStartInfo): void | Promise<void>;
  onCaseDone?(verdict: Verdict): void | Promise<void>;
  onRunEnd?(report: Report): void | Promise<void>;
}

export interface ReporterOptions {
  /** Default: `process.stdout`. Ignored by file reporters that were given a `path`. */
  out?: Writer;
  /** Write the output to this file instead (created with parent directories). */
  path?: string;
  /** Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}
