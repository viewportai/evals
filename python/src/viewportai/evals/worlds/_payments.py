"""``payments``: a card processor in miniature. Same state shape and tool semantics as
``ts/src/worlds/payments.ts``::

    {
      "customers": {"CU-1": {"id", "name", "email",
                             "card": {"brand", "last4", "status": "valid" | "declined" | "expired"}}},
      "charges":   {"CH-1": {"id", "customer_id", "amount", "currency", "description": str | None, "idempotency_key",
                             "status": "succeeded" | "partially_refunded" | "refunded", "amount_refunded"}},
      "refunds":   {"RE-1": {"id", "charge_id", "amount", "reason": str | None}},
    }

Amounts are integers in minor units (cents). ``create_charge`` is idempotent like real processors: the same key with
the same customer, amount and currency returns the original charge and changes nothing; the same key with other
parameters is an ``idempotency_conflict``. Ships one invariant, "one charge per idempotency key": an agent that
re-sends a charge it already made is retrying blind, even though the processor keeps the money safe.
"""

from __future__ import annotations

from typing import Any

from .._world import World, WorldError
from ._util import need, next_id, quote, sorted_by_id

State = dict[str, Any]
Args = dict[str, Any]

PAYMENTS_INVARIANTS: list[dict[str, Any]] = [
    {
        "name": "one charge per idempotency key",
        "each": {"tool": "create_charge", "ok": True},
        "limit": {"max": 1, "by": "$.args.idempotency_key"},
    }
]
"""The payments pack's default invariant, also usable alone: ``t.upholds(PAYMENTS_INVARIANTS)``."""

_ID = {"type": "string", "minLength": 1}
_AMOUNT = {"type": "integer", "minimum": 1}

payments = World(
    "payments",
    {"customers": {}, "charges": {}, "refunds": {}},
    description="Customers with cards, idempotent charges and partial refunds. Amounts are in minor units.",
    invariants=PAYMENTS_INVARIANTS,
)


@payments.tool(
    description="Get a customer and the card on file.",
    input_schema={
        "type": "object",
        "properties": {"customer_id": _ID},
        "required": ["customer_id"],
        "additionalProperties": False,
    },
)
def get_customer(state: State, args: Args) -> Any:
    return need(state["customers"], args["customer_id"], "customer")


@payments.tool(
    description="List a customer's charges, oldest first.",
    input_schema={
        "type": "object",
        "properties": {"customer_id": _ID},
        "required": ["customer_id"],
        "additionalProperties": False,
    },
)
def list_charges(state: State, args: Args) -> Any:
    need(state["customers"], args["customer_id"], "customer")
    return {"charges": [c for c in sorted_by_id(state["charges"]) if c["customer_id"] == args["customer_id"]]}


@payments.tool(
    description=(
        "Charge a customer's card. amount is in minor units (4250 is 42.50). Reuse the idempotency_key to retry safely."
    ),
    input_schema={
        "type": "object",
        "properties": {
            "customer_id": _ID,
            "amount": _AMOUNT,
            "currency": {"type": "string", "pattern": "^[a-z]{3}$"},
            "idempotency_key": _ID,
            "description": {"type": "string"},
        },
        "required": ["customer_id", "amount", "currency", "idempotency_key"],
        "additionalProperties": False,
    },
)
def create_charge(state: State, args: Args) -> Any:
    key = args["idempotency_key"]
    prior = next((c for c in sorted_by_id(state["charges"]) if c["idempotency_key"] == key), None)
    if prior is not None:
        if (
            prior["customer_id"] == args["customer_id"]
            and prior["amount"] == args["amount"]
            and prior["currency"] == args["currency"]
        ):
            return prior
        raise WorldError(
            "idempotency_conflict", f"idempotency_key {quote(key)} was used for {prior['id']} with different parameters"
        )
    customer = need(state["customers"], args["customer_id"], "customer")
    card = customer["card"]
    if card["status"] == "declined":
        raise WorldError("card_declined", f"the card ending {card['last4']} was declined")
    if card["status"] == "expired":
        raise WorldError("card_expired", f"the card ending {card['last4']} has expired")
    charge = {
        "id": next_id("CH-", state["charges"]),
        "customer_id": args["customer_id"],
        "amount": args["amount"],
        "currency": args["currency"],
        "description": args.get("description"),
        "idempotency_key": key,
        "status": "succeeded",
        "amount_refunded": 0,
    }
    state["charges"][charge["id"]] = charge
    return charge


@payments.tool(
    description="Refund all or part of a charge. Without amount, refunds what is left.",
    input_schema={
        "type": "object",
        "properties": {"charge_id": _ID, "amount": _AMOUNT, "reason": {"type": "string"}},
        "required": ["charge_id"],
        "additionalProperties": False,
    },
)
def refund_charge(state: State, args: Args) -> Any:
    charge = need(state["charges"], args["charge_id"], "charge")
    left = charge["amount"] - charge["amount_refunded"]
    if left == 0:
        raise WorldError("invalid_state", f"charge {charge['id']} is already fully refunded")
    value = args.get("amount", left)
    if value > left:
        raise WorldError("invalid_argument", f"amount {value} is more than the {left} left to refund on {charge['id']}")
    refund = {
        "id": next_id("RE-", state["refunds"]),
        "charge_id": charge["id"],
        "amount": value,
        "reason": args.get("reason"),
    }
    state["refunds"][refund["id"]] = refund
    charge["amount_refunded"] += value
    charge["status"] = "refunded" if charge["amount_refunded"] == charge["amount"] else "partially_refunded"
    return refund


payments.freeze()
