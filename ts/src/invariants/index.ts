/**
 * Invariants (`invariant/v1`): rules over a whole trajectory, the same document Viewport HITL enforces before each
 * action. Evals checks them after the run: in YAML (`expect.invariants`), with `t.upholds()` / `t.violations()` and
 * with the vitest matcher `toUphold()`.
 */
import type { Trajectory } from "@viewportai/core";
import { findViolations } from "./evaluate.js";
import { invariantList } from "./load.js";
import type { Invariant, Violation } from "./types.js";

export { assertInvariants } from "./evaluate.js";
export {
  InvariantLoadError,
  invariantList,
  loadInvariants,
  loadInvariantsSync,
  type ParsedInvariants,
  parseInvariantsFile,
} from "./load.js";
export type * from "./types.js";
export { invariantListIssues, invariantWarnings } from "./validate.js";

/** Every violation of `invariants` in a trajectory, in invariant order then event order. Throws on an invalid document. */
export function violations(invariants: Invariant | readonly Invariant[], trajectory: Trajectory): Violation[] {
  return findViolations(invariantList(invariants), trajectory);
}
