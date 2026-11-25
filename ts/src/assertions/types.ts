import type { MatchContext } from "../matchers.js";
import type { PriceTable } from "../pricing.js";
import type { Case } from "../schema.js";
import type { Trajectory } from "../trajectory.js";

export interface AssertionResult {
  /** Stable identifier such as `tools.called`, `budget.cost_usd`, `output[1]`, `custom:no-pii`. */
  name: string;
  pass: boolean;
  message: string;
}

export interface EvalContext {
  case: Case;
  prices: PriceTable;
  match: MatchContext;
  plugins: Record<string, AssertionPlugin>;
}

export type AssertionOutcome = boolean | { pass: boolean; message?: string };

/** A custom assertion. Register it in config under `assertions`, use it in YAML with `custom: [{ use: name }]`. */
export type AssertionPlugin = (args: {
  trajectory: Trajectory;
  options: unknown;
  case: Case;
  prices: PriceTable;
}) => AssertionOutcome | Promise<AssertionOutcome>;

export const ok = (name: string, message: string): AssertionResult => ({ name, pass: true, message });
export const bad = (name: string, message: string): AssertionResult => ({ name, pass: false, message });
