/**
 * `invariant/v1` documents are core's (`@viewportai/core/invariants`): Evals re-exports the authored types and adds
 * its own `expect.invariants` shape and `Violation`.
 */
export type {
  ApprovalSelector,
  EventSelector,
  Invariant,
  ParsedInvariant,
  Selector,
  ToolSelector,
} from "@viewportai/core/invariants";

import type { Invariant } from "@viewportai/core/invariants";

/** `expect.invariants`: a list of invariants and `{ file }` references, or one `{ file }` reference. */
export interface InvariantsFileRef {
  file: string;
}
export type InvariantsExpect = ReadonlyArray<Invariant | InvariantsFileRef> | InvariantsFileRef;

/** One guarded event that breaks an invariant. */
export interface Violation {
  /** The invariant's name. */
  invariant: string;
  /** 0-based index into `trajectory.events` (the event HITL would refuse when replaying). */
  index: number;
  /** One line: the event, what is wrong, and the nearest candidate when there is one. */
  message: string;
}
