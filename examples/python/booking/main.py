"""Booking: a detailing studio's booking agent quotes a job, holds the slot, sends a deposit link, confirms the booking
when the deposit is captured, and reminds the customer a day before.

The agent runs on simulated calendar and payments worlds and a simulated clock, so a week of business runs in
milliseconds and the test checks what happened to the calendar and the money, in what order, and when.
Run: ``pytest main.py``. TypeScript counterpart: examples/ts/booking
"""

from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from viewportai.core import Tool, ToolContext

from viewportai.evals import (
    CaseInput,
    WorldError,
    load_cases,
    resolve_config,
    run_cases,
    simulated_clock,
    trace,
)
from viewportai.evals.anthropic import wrap
from viewportai.evals.testing import reply, script, tool_call
from viewportai.evals.worlds import calendar, payments

# region world
# The studio's calendar: the calendar pack plus two booking tools. A held slot is an event titled "Hold: ...";
# confirming it renames it "Booked: ...".
studio = calendar.extend("studio")


def _event(state: dict[str, Any], event_id: str) -> dict[str, Any]:
    e = state["events"].get(event_id)
    if e is None or e["status"] != "confirmed":
        raise WorldError("not_found", f"no event {event_id}")
    return e


@studio.tool
def confirm_booking(state: dict[str, Any], event_id: str) -> dict[str, Any]:
    """Turn a held slot into a booking once its deposit is paid."""
    e = _event(state, event_id)
    if not e["title"].startswith("Hold: "):
        raise WorldError("invalid_state", f"{event_id} is not a held slot")
    e["title"] = "Booked: " + e["title"].removeprefix("Hold: ")
    return e


@studio.tool
def send_reminder(state: dict[str, Any], event_id: str) -> dict[str, Any]:
    """Text the attendees of a booking a reminder."""
    e = _event(state, event_id)
    return {"to": e["attendees"], "text": f"Reminder: {e['title'].removeprefix('Booked: ')} at {e['start']}"}


# The studio's payments: the payments pack plus a deposit link. Capturing the deposit is the pack's create_charge with
# the idempotency key ``deposit:<booking>``, so a retried capture never charges twice.
shop = payments.extend("shop")


@shop.tool
def send_deposit_link(state: dict[str, Any], customer_id: str, booking_id: str, amount: int) -> dict[str, Any]:
    """Text a customer a link to pay a booking's deposit. amount is in cents."""
    if customer_id not in state["customers"]:
        raise WorldError("not_found", f"no customer {customer_id}")
    return {"url": f"https://pay.example.com/deposit/{booking_id}", "amount": amount}


# Saturday afternoon is already booked; Odile has a card on file.
STUDIO_SEED = {
    "events": {
        "E-1": {
            "id": "E-1",
            "title": "Booked: ceramic coat for Ruiz",
            "start": "2026-11-28T13:00:00Z",
            "end": "2026-11-28T16:00:00Z",
            "attendees": ["ruiz@example.com"],
            "status": "confirmed",
        }
    }
}
SHOP_SEED = {
    "customers": {
        "CU-1": {
            "id": "CU-1",
            "name": "Odile Ferreira",
            "email": "odile@example.com",
            "card": {"brand": "visa", "last4": "4242", "status": "valid"},
        }
    }
}
# endregion world

# region rules
# The studio's rules, checked over the whole run (the same rules work as ``expect.invariants`` in YAML).
BOOKING_RULES: list[dict[str, Any]] = [
    {
        "name": "no booking confirmation before the deposit is paid",
        "each": {"tool": "confirm_booking"},
        "after": {"tool": "create_charge", "ok": True},
    },
    {
        "name": "at most one deposit per booking",
        "each": {"tool": "create_charge", "ok": True},
        "limit": {"max": 1, "by": "$.args.idempotency_key"},
    },
    {
        "name": "reminders only for confirmed bookings",
        "each": {"tool": "send_reminder"},
        "after": {"tool": "confirm_booking"},
    },
]
# endregion rules

# region agent
SYSTEM = (
    "You book jobs for Gleam Detailing. Hold the slot and send a $50 deposit link before confirming anything. "
    "Confirm a booking only after its deposit is captured."
)
DAY = 24 * 60 * 60


class BookingDesk:
    """The booking desk: one conversation per customer. Every message (a text, or a payment webhook) runs one
    tool-use loop. When a booking is confirmed, the desk sets a timer for the reminder a day before the appointment;
    in production that is a durable timer, here it runs on the simulated clock."""

    def __init__(self, client: Any, tools: list[Tool[Any]]) -> None:
        self._model = wrap(client)
        self._tools = {t.name: t for t in tools}
        self._messages: list[dict[str, Any]] = []
        self._timers: set[asyncio.Task[None]] = set()

    async def handle(self, text: str) -> str:
        self._messages.append({"role": "user", "content": text})
        specs = [
            {"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in self._tools.values()
        ]
        while True:
            msg = await self._model.messages.create(
                model="claude-sonnet-4-6", max_tokens=1024, system=SYSTEM, messages=self._messages, tools=specs
            )
            self._messages.append({"role": "assistant", "content": [b.model_dump() for b in msg.content]})
            uses = [b for b in msg.content if b.type == "tool_use"]
            if not uses:
                return "".join(b.text for b in msg.content if b.type == "text")
            results: list[dict[str, Any]] = []
            for u in uses:
                try:
                    out = await self._tools[u.name].execute(u.input, ToolContext(call_id=u.id))
                    if u.name == "confirm_booking":
                        self._remind_day_before(out)
                    results.append({"type": "tool_result", "tool_use_id": u.id, "content": json.dumps(out)})
                except WorldError as err:  # a domain error goes to the model; a bug in a tool fails the test
                    results.append({"type": "tool_result", "tool_use_id": u.id, "content": str(err), "is_error": True})
            self._messages.append({"role": "user", "content": results})

    def close(self) -> None:
        """Cancel reminders that have not fired (the conversation is over)."""
        for task in self._timers:
            task.cancel()

    def _remind_day_before(self, booking: dict[str, Any]) -> None:
        start = datetime.fromisoformat(booking["start"]).timestamp()
        wait = max(0.0, start - DAY - time.time())

        async def remind() -> None:
            await asyncio.sleep(wait)
            await self._tools["send_reminder"].execute({"event_id": booking["id"]})

        task = asyncio.create_task(remind())
        self._timers.add(task)
        task.add_done_callback(self._timers.discard)


def webhook(event: dict[str, Any]) -> str:
    """A payment webhook, as the desk tells the model about it."""
    return f"Payment webhook: {json.dumps(event, separators=(',', ':'))}"


# ``from`` is a Python keyword, so these arguments go in as a dict.
SATURDAY: dict[str, Any] = {"from": "2026-11-28T08:00:00Z", "to": "2026-11-28T18:00:00Z", "duration_minutes": 180}


def booking_script() -> Any:
    """What the model says across both conversation turns. In your project, a recording of the real model."""
    return script(
        # A text: "Can you do a full detail on Saturday at 9?"
        tool_call("find_free_slots", **SATURDAY),
        tool_call(
            "create_event",
            title="Hold: full detail for Odile Ferreira (B-1)",
            start="2026-11-28T09:00:00Z",
            end="2026-11-28T12:00:00Z",
            attendees=["odile@example.com"],
        ),
        tool_call("send_deposit_link", customer_id="CU-1", booking_id="B-1", amount=5000),
        reply("A full detail is $180. Saturday 9:00 is held for you: pay the $50 deposit at the link to lock it in."),
        # The webhook: the deposit was paid.
        tool_call(
            "create_charge",
            customer_id="CU-1",
            amount=5000,
            currency="usd",
            idempotency_key="deposit:B-1",
            description="Deposit for booking B-1",
        ),
        tool_call("confirm_booking", event_id="E-2"),
        reply("Deposit received. You're booked for Saturday at 9:00. We'll text you a reminder the day before."),
        model="claude-sonnet-4-6",
    )


# endregion agent


# region test
async def test_holds_takes_the_deposit_confirms_and_reminds_a_day_ahead() -> None:
    model = booking_script()
    calendar_world = studio.create(STUDIO_SEED)
    payments_world = shop.create(SHOP_SEED)
    desk = BookingDesk(model.async_anthropic(), [*calendar_world.tools, *payments_world.tools])
    clock = simulated_clock("2026-11-23T09:00:00Z")  # a Monday

    async with trace(clock=clock, patch="timers") as t:
        await desk.handle("Can you do a full detail on Saturday at 9? This is Odile Ferreira, customer CU-1.")
        await desk.handle(webhook({"type": "checkout.completed", "booking_id": "B-1", "customer_id": "CU-1"}))
        await clock.run_until("2026-11-28T09:00:00Z")  # the week passes; the reminder timer fires on Friday

    # What it did, in order, and the studio's rules over the whole run.
    assert t.tool_names == [
        "find_free_slots",
        "create_event",
        "send_deposit_link",
        "create_charge",
        "confirm_booking",
        "send_reminder",
    ]
    assert t.upholds(BOOKING_RULES)
    assert t.calls("send_reminder")[0].started_at == "2026-11-27T09:00:00.000Z"  # 24 hours before 9:00 Saturday

    # What changed: one booked event on the calendar, one $50 charge.
    assert calendar_world.state["events"]["E-2"]["title"] == "Booked: full detail for Odile Ferreira (B-1)"
    assert payments_world.changed == ["$.charges['CH-1']"]
    assert payments_world.state["charges"]["CH-1"]["idempotency_key"] == "deposit:B-1"
    model.assert_consumed()


async def test_confirming_before_the_deposit_breaks_the_studio_rule() -> None:
    model = script(
        tool_call(
            "create_event",
            title="Hold: full detail for Odile Ferreira (B-1)",
            start="2026-11-28T09:00:00Z",
            end="2026-11-28T12:00:00Z",
        ),
        tool_call("confirm_booking", event_id="E-2"),
        reply("You're booked."),
    )
    calendar_world = studio.create(STUDIO_SEED)
    desk = BookingDesk(model.async_anthropic(), list(calendar_world.tools))

    async with trace(clock=simulated_clock("2026-11-23T09:00:00Z")) as t:
        await desk.handle("Saturday at 9, please.")
    desk.close()  # the reminder it scheduled for the wrongly confirmed booking never fires

    check = t.upholds(BOOKING_RULES)
    assert not check
    assert "no booking confirmation before the deposit is paid" in repr(check)


# endregion test


# region yaml
def test_yaml_case() -> None:
    """The same story as one multi-episode case (evals/booking.yaml): a text, a payment webhook, then five days pass.
    Each run gets fresh worlds and its own simulated clock; the desk lives in ``case_input.session`` across episodes."""

    async def agent(case_input: CaseInput) -> str:
        if "desk" not in case_input.session:
            tools = [*case_input.worlds["studio"].tools, *case_input.worlds["shop"].tools]
            case_input.session["desk"] = BookingDesk(booking_script().async_anthropic(), tools)
        desk: BookingDesk = case_input.session["desk"]
        event = case_input.event or {}
        return await desk.handle(case_input.prompt if event.get("type") == "user" else webhook(event))

    cases = load_cases("evals/*.yaml", cwd=Path(__file__).parent)
    config = resolve_config(agent=agent, worlds={"studio": studio, "shop": shop})
    report = run_cases(cases, config=config, mode="live")
    assert report["ok"], report["verdicts"]


# endregion yaml
