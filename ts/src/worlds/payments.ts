/**
 * `payments`: a card processor in miniature.
 *
 * ```ts
 * interface PaymentsState {
 *   customers: Record<string, Customer>;  // keyed by id, "CU-1"
 *   charges: Record<string, Charge>;      // keyed by id, "CH-1"
 *   refunds: Record<string, Refund>;      // keyed by id, "RE-1"
 * }
 * Customer = { id, name, email, card: { brand, last4, status: "valid" | "declined" | "expired" } }
 * Charge   = { id, customer_id, amount, currency, description: string | null, idempotency_key,
 *              status: "succeeded" | "partially_refunded" | "refunded", amount_refunded }
 * Refund   = { id, charge_id, amount, reason: string | null }
 * ```
 *
 * Amounts are integers in minor units (cents). `create_charge` is idempotent like real processors: the same key with
 * the same customer, amount and currency returns the original charge and changes nothing; the same key with other
 * parameters is an `idempotency_conflict`. Ships one invariant, "one charge per idempotency key": an agent that
 * re-sends a charge it already made is retrying blind, even though the processor keeps the money safe.
 */
import type { Invariant } from "../invariants/types.js";
import { defineWorld, WorldError } from "../world/world.js";
import { need, nextId, put, sortedById } from "./util.js";

export interface Card {
  brand: string;
  last4: string;
  status: "valid" | "declined" | "expired";
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  card: Card;
}

export interface Charge {
  id: string;
  customer_id: string;
  amount: number;
  currency: string;
  description: string | null;
  idempotency_key: string;
  status: "succeeded" | "partially_refunded" | "refunded";
  amount_refunded: number;
}

export interface Refund {
  id: string;
  charge_id: string;
  amount: number;
  reason: string | null;
}

export interface PaymentsState {
  customers: Record<string, Customer>;
  charges: Record<string, Charge>;
  refunds: Record<string, Refund>;
}

/** The payments pack's default invariant, also usable alone: `t.upholds(paymentsInvariants)`. */
export const paymentsInvariants: readonly Invariant[] = [
  {
    name: "one charge per idempotency key",
    each: { tool: "create_charge", ok: true },
    limit: { max: 1, by: "$.args.idempotency_key" },
  },
];

const id = { type: "string", minLength: 1 } as const;
const amount = { type: "integer", minimum: 1 } as const;

export const payments = defineWorld<PaymentsState>({
  name: "payments",
  description: "Customers with cards, idempotent charges and partial refunds. Amounts are in minor units.",
  state: { customers: {}, charges: {}, refunds: {} },
  invariants: paymentsInvariants,
})
  .tool(
    "get_customer",
    {
      description: "Get a customer and the card on file.",
      input_schema: {
        type: "object",
        properties: { customer_id: id },
        required: ["customer_id"],
        additionalProperties: false,
      },
    },
    (state, { customer_id }) => need(state.customers, customer_id, "customer"),
  )
  .tool(
    "list_charges",
    {
      description: "List a customer's charges, oldest first.",
      input_schema: {
        type: "object",
        properties: { customer_id: id },
        required: ["customer_id"],
        additionalProperties: false,
      },
    },
    (state, { customer_id }) => {
      need(state.customers, customer_id, "customer");
      return { charges: sortedById(state.charges).filter((c) => c.customer_id === customer_id) };
    },
  )
  .tool(
    "create_charge",
    {
      description:
        "Charge a customer's card. amount is in minor units (4250 is 42.50). Reuse the idempotency_key to retry safely.",
      input_schema: {
        type: "object",
        properties: {
          customer_id: id,
          amount,
          currency: { type: "string", pattern: "^[a-z]{3}$" },
          idempotency_key: id,
          description: { type: "string" },
        },
        required: ["customer_id", "amount", "currency", "idempotency_key"],
        additionalProperties: false,
      },
    },
    (state, { customer_id, amount: cents, currency, idempotency_key, description }) => {
      const prior = sortedById(state.charges).find((c) => c.idempotency_key === idempotency_key);
      if (prior) {
        if (prior.customer_id === customer_id && prior.amount === cents && prior.currency === currency) return prior;
        throw new WorldError(
          "idempotency_conflict",
          `idempotency_key ${JSON.stringify(idempotency_key)} was used for ${prior.id} with different parameters`,
        );
      }
      const customer = need(state.customers, customer_id, "customer");
      if (customer.card.status === "declined")
        throw new WorldError("card_declined", `the card ending ${customer.card.last4} was declined`);
      if (customer.card.status === "expired")
        throw new WorldError("card_expired", `the card ending ${customer.card.last4} has expired`);
      const charge: Charge = {
        id: nextId("CH-", state.charges),
        customer_id,
        amount: cents,
        currency,
        description: description ?? null,
        idempotency_key,
        status: "succeeded",
        amount_refunded: 0,
      };
      put(state.charges, charge.id, charge);
      return charge;
    },
  )
  .tool(
    "refund_charge",
    {
      description: "Refund all or part of a charge. Without amount, refunds what is left.",
      input_schema: {
        type: "object",
        properties: { charge_id: id, amount, reason: { type: "string" } },
        required: ["charge_id"],
        additionalProperties: false,
      },
    },
    (state, { charge_id, amount: cents, reason }) => {
      const charge = need(state.charges, charge_id, "charge");
      const left = charge.amount - charge.amount_refunded;
      if (left === 0) throw new WorldError("invalid_state", `charge ${charge.id} is already fully refunded`);
      const value = cents ?? left;
      if (value > left)
        throw new WorldError(
          "invalid_argument",
          `amount ${value} is more than the ${left} left to refund on ${charge.id}`,
        );
      const refund: Refund = {
        id: nextId("RE-", state.refunds),
        charge_id: charge.id,
        amount: value,
        reason: reason ?? null,
      };
      put(state.refunds, refund.id, refund);
      charge.amount_refunded += value;
      charge.status = charge.amount_refunded === charge.amount ? "refunded" : "partially_refunded";
      return refund;
    },
  );
