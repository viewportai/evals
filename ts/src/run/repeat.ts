/**
 * `repeat`: run a nondeterministic test body several times and pass on a threshold, with the same semantics as a
 * YAML case's `runs` / `pass_threshold` / `min_passes`. Works with any test runner.
 *
 * ```ts
 * test("refunds reliably", repeat({ runs: 5, passThreshold: 0.8 }, async () => { ... }));
 * ```
 */
import { msg } from "../messages.js";
import { requiredPasses } from "./runner.js";

export interface RepeatOptions {
  runs: number;
  /** Fraction of runs that must pass, (0, 1]. Default 1. */
  passThreshold?: number;
  /** Or an absolute count. */
  minPasses?: number;
}

/** Thrown when too few repetitions passed. `failures` holds each failed run's error. */
export class RepeatError extends Error {
  override readonly name = "RepeatError";
  constructor(
    message: string,
    readonly passes: number,
    readonly required: number,
    readonly failures: ReadonlyArray<{ run: number; error: unknown }>,
  ) {
    super(message);
  }
}

export function repeat<A extends unknown[]>(
  options: RepeatOptions,
  fn: (...args: A) => unknown,
): (...args: A) => Promise<void> {
  const { runs } = options;
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError(`repeat: runs must be an integer >= 1, got ${runs}`);
  const thresholds: { pass_threshold?: number; min_passes?: number } = {};
  if (options.passThreshold !== undefined) thresholds.pass_threshold = options.passThreshold;
  if (options.minPasses !== undefined) thresholds.min_passes = options.minPasses;
  const required = requiredPasses(thresholds, runs);
  if (required > runs) throw new RangeError(`repeat: minPasses ${required} is greater than runs (${runs})`);
  return async (...args: A) => {
    let passes = 0;
    const failures: Array<{ run: number; error: unknown }> = [];
    for (let i = 0; i < runs; i++) {
      try {
        await fn(...args);
        passes++;
      } catch (error) {
        failures.push({ run: i + 1, error });
      }
      const remaining = runs - i - 1;
      if (passes >= required || passes + remaining < required) break;
    }
    if (passes >= required) return;
    const summary = msg("verdict.runs_summary", { passes, total: runs, required });
    const detail = failures.map(
      ({ run, error }) => `  run ${run}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
    throw new RepeatError([summary, ...detail].join("\n"), passes, required, failures);
  };
}
