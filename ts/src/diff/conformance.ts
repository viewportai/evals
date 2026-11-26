/** Diff vectors (spec/conformance/diff): `trajectoryDiff(baseline, candidate, options)` is the output. */
import type { Trajectory } from "@viewportai/core";
import type { Invariant } from "../invariants/index.js";
import { DEFAULT_PRICES, mergePrices, type PriceTable } from "../pricing.js";
import { trajectoryDiff } from "./index.js";

export interface DiffVector {
  name: string;
  baseline: Trajectory;
  candidate: Trajectory;
  prices?: PriceTable;
  invariants?: Invariant[];
  source?: string;
  expected?: unknown;
}

export function runDiffVector(v: DiffVector): unknown {
  return trajectoryDiff(v.baseline, v.candidate, {
    prices: v.prices ? mergePrices(v.prices, DEFAULT_PRICES) : DEFAULT_PRICES,
    ...(v.invariants !== undefined ? { invariants: v.invariants } : {}),
    ...(v.source !== undefined ? { source: v.source } : {}),
  });
}
