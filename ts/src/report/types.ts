/**
 * The reporter interface: three hooks, called in order, plus optional live hooks for reporters that stream a run
 * as it happens (the results directory). Every hook is optional.
 */
import type { Event } from "@viewportai/core";
import type { LoadedCase } from "../case/load.js";
import type { Mode, Report, TrajectoryHeader, Verdict, WorldStates } from "../run/runner.js";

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
  /** Live, synchronous: a case begins. */
  onCaseStart?(c: LoadedCase): void;
  /** Live, synchronous: an attempt begins (again, with the same number, on a retry). */
  onAttemptStart?(c: LoadedCase, attempt: number, header: TrajectoryHeader): void;
  /** Live, synchronous: an event of that attempt was captured. */
  onEvent?(c: LoadedCase, attempt: number, event: Event): void;
  /** Live, synchronous: the declared worlds' states before and after an evaluated attempt. */
  onWorlds?(c: LoadedCase, attempt: number, worlds: Readonly<Record<string, WorldStates>>): void;
}

export interface ReporterOptions {
  /** Default: `process.stdout`. Ignored by file reporters that were given a `path`. */
  out?: Writer;
  /** Write the output to this file instead (created with parent directories). */
  path?: string;
  /** Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}
