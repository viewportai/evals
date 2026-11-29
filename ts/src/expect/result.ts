import { compareCodePoints } from "@viewportai/core";

/** One assertion's outcome. The wire shape of `evals/verdict/v1` assertions. */
export interface AssertionResult {
  /** Stable name: `tools.exactly`, `budget.cost_usd`, `tools.calls[0](issue_refund)`, `use:no-pii`. */
  name: string;
  passed: boolean;
  /** Human message from the shared catalog. */
  message: string;
  expected?: unknown;
  actual?: unknown;
  /** 0 to 1, reported and never gated (sequence similarity, judge score). */
  score?: number;
  /** A passing assertion worth a second look, never a failure: an invariant whose `each` matched no event. */
  note?: string;
}

export function result(
  name: string,
  passed: boolean,
  message: string,
  expected?: unknown,
  actual?: unknown,
  score?: number,
): AssertionResult {
  const r: AssertionResult = { name, passed, message };
  if (expected !== undefined) r.expected = expected;
  if (actual !== undefined) r.actual = actual;
  if (score !== undefined) r.score = score;
  return r;
}

/** Round half up to 4 decimals, identically in both languages. */
export const round4 = (x: number): number => Math.floor(x * 1e4 + 0.5) / 1e4;

/**
 * Entries of a name-keyed map in code point order of their keys. JavaScript would put integer-like keys first and
 * Python keeps insertion order, so both languages sort to report map-shaped expectations in the same order.
 */
export const sortedEntries = <V>(o: Readonly<Record<string, V>>): Array<[string, V]> =>
  Object.entries(o).sort(([a], [b]) => compareCodePoints(a, b));
