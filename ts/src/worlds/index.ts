/**
 * `@viewportai/evals/worlds`: ready-made simulated worlds. Each is a `World` with documented state, realistic tools
 * and seeds that deep-merge over an empty default. Python's `viewportai.evals.worlds` has the same state shapes and
 * tool semantics, pinned by spec/conformance/worlds.
 *
 * ```ts
 * import { payments } from "@viewportai/evals/worlds";
 * const w = payments.create({ customers: { "CU-1": { id: "CU-1", name: "Ada", email: "ada@example.com",
 *   card: { brand: "visa", last4: "4242", status: "valid" } } } });
 * ```
 */
import type { AnyWorld } from "../world/world.js";
import { calendar } from "./calendar.js";
import { crm } from "./crm.js";
import { inbox } from "./inbox.js";
import { payments } from "./payments.js";

export { type CalendarEvent, type CalendarState, calendar } from "./calendar.js";
export { type Contact, type CrmState, crm, type Deal, type DealStage } from "./crm.js";
export { type Folder, type InboxState, inbox, type Message } from "./inbox.js";
export {
  type Card,
  type Charge,
  type Customer,
  type PaymentsState,
  payments,
  paymentsInvariants,
  type Refund,
} from "./payments.js";

/** Every pack by name. YAML `use: crm` resolves here when the config registers no world of that name. */
export const packs: Readonly<Record<string, AnyWorld>> = Object.freeze({ calendar, crm, inbox, payments });
