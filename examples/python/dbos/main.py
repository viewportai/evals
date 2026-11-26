"""DBOS on simulated time: a workflow that sleeps 24 hours durably runs in milliseconds, and a multi-episode case
starts a reminder workflow in one episode and sees it fire after an ``advance``.

Python only: the DBOS bridge is not in the TypeScript package. Run with ``pytest main.py``.
"""

import asyncio
import tempfile
import time

from dbos import DBOS
from viewportai.core import span

from viewportai.evals import CaseInput, parse_case_file, resolve_config, run_cases, simulated_clock, trace

# region workflow
DBOS(
    config={"name": "viewport-evals-dbos-example", "system_database_url": f"sqlite:///{tempfile.mkdtemp()}/dbos.sqlite"}
)


@DBOS.step()
async def send_reminder(booking: str) -> str:
    with span({"type": "tool_call", "tool_name": "send_reminder", "args": {"booking": booking}}) as s:
        s.set(result="sent")
    return f"reminded {booking}"


@DBOS.workflow()
async def booking_reminder(booking: str) -> str:
    await DBOS.sleep_async(24 * 3600)  # durable: the wake-up time is stored in DBOS's system database
    return await send_reminder(booking)


# endregion workflow


# region sleep
async def test_a_24_hour_durable_sleep_runs_in_milliseconds() -> None:
    clock = simulated_clock("2026-11-25T09:00:00Z")
    started = time.perf_counter()

    async with trace(clock=clock, patch="timers") as t:
        t.output = await booking_reminder("B-1001")

    assert time.perf_counter() - started < 2.0
    assert t.output == "reminded B-1001"
    assert t.calls("send_reminder")[0].started_at == "2026-11-26T09:00:00.000Z"  # 24 simulated hours later


# endregion sleep

# region episodes
CASE = """
id: booked-then-reminded
clock: { start: 2026-11-25T09:00:00Z }
allow_empty: true    # no model in this example: the agent starts a workflow and returns
input:
  script:
    - event: { type: payment.succeeded, booking: B-2002 }
    - advance: 24h
expect:
  events:
    - { type: tool_call, where: { tool_name: send_reminder, episode_id: ep_1, started_at: "2026-11-26T09:00:00.000Z" } }
"""


async def agent(case_input: CaseInput) -> str:
    event = case_input.event or {}
    # start_workflow_async keeps the trace's context, so the workflow's sleep and events follow the case. The sync
    # DBOS.start_workflow runs on DBOS's thread pool: its sleeps would run in real time and nothing would be captured.
    await DBOS.start_workflow_async(booking_reminder, event["booking"])
    return "booked"


def test_the_reminder_fires_on_the_advance_episode() -> None:
    report = run_cases(parse_case_file(CASE, "evals/booking.yaml"), config=resolve_config(agent=agent), mode="live")
    assert report["ok"], report["verdicts"]


# endregion episodes


def setup_module() -> None:
    DBOS.launch()
    asyncio.run(send_reminder("warm-up"))  # DBOS's first call pays one-time setup


def teardown_module() -> None:
    DBOS.destroy(destroy_registry=True)
