"""DBOS durable sleeps on a simulated clock (DESIGN 20.4): a workflow that waits 24 hours with DBOS.sleep_async runs
in milliseconds under trace(clock=..., patch="timers"), on DBOS's default SQLite system database, offline."""

from __future__ import annotations

import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from dbos import DBOS
from viewportai.core import span

from viewportai.evals import simulated_clock, trace


@pytest.fixture
def dbos(tmp_path: Path) -> Iterator[Any]:
    DBOS(config={"name": "viewport-evals-test", "system_database_url": f"sqlite:///{tmp_path / 'dbos.sqlite'}"})

    @DBOS.step()
    async def send_reminder(booking: str) -> str:
        with span({"type": "tool_call", "tool_name": "send_reminder", "args": {"booking": booking}}) as s:
            s.set(result="sent")
        return f"reminded {booking}"

    @DBOS.workflow()
    async def booking_reminder(booking: str) -> str:
        await DBOS.sleep_async(24 * 3600)  # durable: the wake-up time is stored in the system database
        return await send_reminder(booking)

    @DBOS.workflow()
    async def warm_up() -> None:
        await send_reminder("warm-up")  # DBOS's first workflow pays one-time setup (thread pool, database)

    DBOS.launch()
    try:
        yield booking_reminder, warm_up
    finally:
        DBOS.destroy(destroy_registry=True)


async def test_a_24h_durable_sleep_runs_in_milliseconds(dbos: Any) -> None:
    booking_reminder, warm_up = dbos
    await warm_up()
    clock = simulated_clock("2026-11-25T09:00:00Z")
    t0 = time.perf_counter()
    async with trace(clock=clock, patch="timers", fixture=False, allow_empty=True, instrument=False) as t:
        t.output = await booking_reminder("B-1001")
    assert time.perf_counter() - t0 < 1.0
    assert t.output == "reminded B-1001"
    assert t.tool_names == ["send_reminder"]
    assert t.tool_calls[0].started_at == "2026-11-26T09:00:00.000Z"  # the step ran 24 simulated hours later
    data = t.to_json()
    assert data["started_at"] == "2026-11-25T09:00:00.000Z"
    assert data["attributes"]["viewport.evals.clock"] == "simulated"


@pytest.fixture
def sync_dbos(tmp_path: Path) -> Iterator[Any]:
    DBOS(config={"name": "viewport-evals-sync", "system_database_url": f"sqlite:///{tmp_path / 'dbos.sqlite'}"})

    @DBOS.step()
    def send_reminder(booking: str) -> str:
        with span({"type": "tool_call", "tool_name": "send_reminder", "args": {"booking": booking}}) as s:
            s.set(result="sent")
        return f"reminded {booking}"

    @DBOS.workflow()
    def booking_reminder(booking: str) -> str:
        DBOS.sleep(24 * 3600)  # sync durable sleep: time.sleep on a worker thread
        return send_reminder(booking)

    @DBOS.workflow()
    def warm_up() -> str:
        return send_reminder("warm-up")

    DBOS.launch()
    try:
        yield booking_reminder, warm_up
    finally:
        DBOS.destroy(destroy_registry=True)


async def test_a_24h_sync_durable_sleep_runs_in_milliseconds(sync_dbos: Any) -> None:
    import asyncio

    booking_reminder, warm_up = sync_dbos
    await asyncio.to_thread(warm_up)
    clock = simulated_clock("2026-11-25T09:00:00Z")
    t0 = time.perf_counter()
    async with trace(clock=clock, patch="timers", fixture=False, allow_empty=True, instrument=False) as t:
        t.output = await asyncio.to_thread(booking_reminder, "B-2002")
    assert time.perf_counter() - t0 < 1.0
    assert t.output == "reminded B-2002"
    assert t.tool_calls[0].started_at == "2026-11-26T09:00:00.000Z"


async def test_time_sleep_on_a_worker_thread_follows_the_clock_but_not_on_the_loop() -> None:
    import asyncio

    clock = simulated_clock()
    async with trace(clock=clock, patch="timers", fixture=False, allow_empty=True, instrument=False):
        t0 = time.perf_counter()
        await asyncio.to_thread(time.sleep, 3600)  # an hour of simulated time
        assert time.perf_counter() - t0 < 1.0
        time.sleep(0.001)  # noqa: ASYNC251 - on the loop's own thread time.sleep stays real
    assert clock.iso() == "2026-01-01T01:00:00.000Z"
    assert time.sleep.__name__ == "sleep"  # restored


INQUIRY_TO_REMINDER = """
id: inquiry-to-paid-booking-to-reminder
clock: { start: 2026-11-25T09:00:00Z }
allow_empty: true
input:
  script:
    - user: Can you do a full detail Saturday at 9?
    - approval: { status: approved, approval_id: ap_1, tool_name: send_quote, by: owner }
    - event: { type: payment.succeeded, booking: B-3003, amount_cents: 15000 }
    - advance: 24h
expect:
  tools: { in_order: [ draft_quote, send_quote, confirm_booking, send_reminder ] }
  invariants:
    - name: quote-needs-approval
      each: { tool: send_quote }
      after: { approval: { tool: send_quote, status: approved } }
"""


def _why(v: Any) -> str:
    """The verdict's failing assertions and error, so a CI log shows the reason and not just the status."""
    failed = [a for r in v.get("runs", []) for a in r.get("assertions", []) if not a.get("passed")]
    return f"status={v['status']} error={v.get('error')} failed={failed}"


async def test_inquiry_to_paid_booking_to_reminder_is_one_yaml_case(dbos: Any) -> None:
    """Multi-episode acceptance: the episodes of a booking (inquiry, staff approval, payment webhook, a durable 24-hour
    reminder) as one case file, on a per-run simulated clock, in milliseconds of wall time."""
    from viewportai.core import emit

    from viewportai.evals import CaseInput, RunOptions, arun_case, resolve_config
    from viewportai.evals._case.load import parse_case_file

    booking_reminder, warm_up = dbos
    await warm_up()

    def tool(name: str, **args: Any) -> None:
        with span({"type": "tool_call", "tool_name": name, "args": args}) as s:
            s.set(result="ok")

    async def agent(inp: CaseInput) -> str:
        event = inp.event or {}
        if event["type"] == "user":
            tool("draft_quote", text=inp.prompt)
            return "quote drafted, waiting for the owner"
        if event["type"] == "approval":
            emit(
                {"type": "approval", "decision": "ask", "status": event["status"], "tool_name": "send_quote",
                 "approval_id": event["approval_id"]}
            )  # fmt: skip
            tool("send_quote", approval_id=event["approval_id"])
            return "quote sent"
        tool("confirm_booking", booking=event["booking"])
        await DBOS.start_workflow_async(booking_reminder, event["booking"])  # sleeps 24h in DBOS
        return "booked"

    [lc] = parse_case_file(INQUIRY_TO_REMINDER, "evals/booking.yaml")
    t0 = time.perf_counter()
    v = await arun_case(lc, RunOptions(config=resolve_config(agent=agent), mode="live"))
    assert time.perf_counter() - t0 < 2.0
    assert v["status"] == "pass", _why(v)
    events = v["runs"][0]["trajectory"]["events"]
    reminder = next(e for e in events if e.get("tool_name") == "send_reminder")
    assert reminder["episode_id"] == "ep_3"
    assert reminder["started_at"] == "2026-11-26T09:00:00.000Z"
    assert [e["type"] for e in events if e["type"] in ("suspend", "resume")] == ["suspend", "resume"]
