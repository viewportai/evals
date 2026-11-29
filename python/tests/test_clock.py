"""SimulatedClock: the shared vectors (spec/conformance/clock, also run by TypeScript), patching and busy holds.
Set VIEWPORT_UPDATE_GOLDENS=1 to fill missing `expected` values (review the diff)."""

from __future__ import annotations

import asyncio
import os
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from viewportai.core import ViewportError, iso_timestamp, parse_duration
from viewportai.core.yaml import load_yaml

from viewportai.evals.clock import SimulatedClock, simulated_clock

VECTORS = Path(__file__).resolve().parents[2] / "spec" / "conformance" / "clock"


def _ms(v: Any) -> float:
    return float(parse_duration(v)) if isinstance(v, str) else float(v)


async def run_vector(v: dict[str, Any]) -> dict[str, Any]:
    clock = simulated_clock(v.get("start"), max_simulated=v.get("max_simulated", "30d"))
    wakes: list[list[str]] = []
    tasks: dict[str, asyncio.Task[None]] = {}

    def start(spec: dict[str, Any]) -> None:
        async def sleeper() -> None:
            await clock.sleep(_ms(spec["ms"]))
            wakes.append([spec["id"], iso_timestamp(clock.now())])
            if "then" in spec:
                start(spec["then"])

        tasks[spec["id"]] = asyncio.create_task(sleeper())

    try:
        for step in v["steps"]:
            if "sleep" in step:
                start(step["sleep"])
                await asyncio.sleep(0)
            elif "cancel" in step:
                tasks[step["cancel"]].cancel()
                await asyncio.sleep(0)
            elif "advance" in step:
                await clock.advance(step["advance"])
            elif "run_until" in step:
                await clock.run_until(step["run_until"])
            elif "idle" in step:
                await clock.idle()
            elif "mark" in step:
                wakes.append([step["mark"], iso_timestamp(clock.now())])
    except ViewportError as err:
        return {"wakes": wakes, "error": err.code}
    finally:
        for t in tasks.values():
            t.cancel()
    return {"wakes": wakes, "now": iso_timestamp(clock.now())}


def _vectors() -> list[tuple[str, dict[str, Any]]]:
    out: list[tuple[str, dict[str, Any]]] = []
    for p in sorted(VECTORS.glob("*.yaml")):
        for v in load_yaml(p.read_text(encoding="utf-8")).value["vectors"]:
            out.append((f"{p.name}#{v['name']}", v))
    return out


@pytest.mark.parametrize(("vid", "vector"), _vectors(), ids=[i for i, _ in _vectors()])
async def test_clock_vector(vid: str, vector: dict[str, Any]) -> None:
    out = await run_vector(vector)
    if "expected" not in vector and os.environ.get("VIEWPORT_UPDATE_GOLDENS"):
        pytest.skip(f"pending: {out}")
    assert out == vector["expected"], vid


async def test_hold_keeps_time_still_while_real_work_runs() -> None:
    clock = simulated_clock()
    fired: list[float] = []

    async def timer() -> None:
        await clock.sleep(1000)
        fired.append(clock.now())

    async def real_work() -> str:
        await asyncio.sleep(0.02)  # real I/O the clock cannot see
        return "done"

    t = asyncio.create_task(timer())
    held = asyncio.create_task(clock.hold(real_work()))
    idle = asyncio.create_task(clock.idle())
    await asyncio.sleep(0.005)
    assert fired == [] and clock.busy  # time does not jump while real work is in flight
    assert await held == "done"
    await idle
    await t
    assert fired == [clock.start + 1000]


async def test_patched_loop_time_runs_asyncio_on_simulated_time() -> None:
    clock = simulated_clock("2026-11-25T09:00:00Z")
    t0 = time.perf_counter()
    with clock.patched(timers=True):
        task = asyncio.create_task(asyncio.sleep(3 * 24 * 3600, result="woke"))
        waited = asyncio.create_task(asyncio.wait_for(asyncio.Event().wait(), timeout=3600))
        await clock.idle()
        assert await task == "woke"
        with pytest.raises(TimeoutError):
            await waited
    assert time.perf_counter() - t0 < 5
    assert clock.iso() == "2026-11-28T09:00:00.000Z"


async def test_patched_wall_clock_follows_with_time_machine() -> None:
    # A start far from today, so "the patch is gone" never depends on the date the test runs.
    clock = simulated_clock("2001-11-25T09:00:00Z")
    with clock.patched():
        assert datetime.now(UTC).isoformat().startswith("2001-11-25T09:00:00")
        await clock.advance("1d")
        assert datetime.now(UTC).isoformat().startswith("2001-11-26T09:00:00")
        assert round(time.time()) == round(clock.now() / 1000)
    assert datetime.now(UTC).year != 2001


def test_bad_input_and_set() -> None:
    clock = SimulatedClock(1000.0)
    clock.set("2026-01-02T00:00:00Z")
    assert clock.iso() == "2026-01-02T00:00:00.000Z"
    assert clock.pending == 0
    with pytest.raises(ValueError, match="non-negative"):
        asyncio.run(clock.advance(-1))
    with pytest.raises(ValueError, match="non-negative"):
        asyncio.run(clock.sleep(-1))
    assert SimulatedClock(datetime(2026, 1, 1)).now() == 1767225600000.0


async def test_trace_on_a_simulated_clock_auto_advances_and_stamps_simulated_time() -> None:
    from viewportai.core import emit

    from viewportai.evals import trace

    clock = simulated_clock("2026-11-25T09:00:00Z")
    t0 = time.perf_counter()
    async with trace(clock=clock, fixture=False, allow_empty=True, patch="timers") as t:
        emit({"type": "message", "role": "user", "content": "book it"})
        await asyncio.sleep(3 * 24 * 3600)  # a 3-day reminder written against plain asyncio
        emit({"type": "message", "role": "assistant", "content": f"reminder at {datetime.now(UTC).isoformat()}"})
        await clock.sleep(3600 * 1000)
        t.output = "sent"
    assert time.perf_counter() - t0 < 5
    data = t.to_json()
    assert data["attributes"]["viewport.evals.clock"] == "simulated"
    assert data["started_at"] == "2026-11-25T09:00:00.000Z"
    assert data["events"][1]["content"].startswith("reminder at 2026-11-28T09:00:00")
    assert isinstance(data["events"][1]["attributes"]["viewport.evals.wall_ms"], int)
    assert clock.iso() == "2026-11-28T10:00:00.000Z"


async def test_a_runaway_interval_stops_the_trace() -> None:
    from viewportai.evals import ViewportEvalsError, trace

    clock = simulated_clock(max_simulated="1d")

    async def forever() -> None:
        async with trace(clock=clock, fixture=False, allow_empty=True):
            while True:
                await clock.sleep(3600 * 1000)

    with pytest.raises(ViewportEvalsError) as err:
        await forever()
    assert err.value.code == "evals.simulated_time_exceeded"


async def test_core_tool_calls_hold_the_clock() -> None:
    from viewportai.core import tool

    from viewportai.evals import trace

    clock = simulated_clock()
    fired: list[float] = []

    @tool
    async def slow_lookup(order_id: str) -> str:
        """Real I/O the clock cannot see."""
        await asyncio.get_running_loop().run_in_executor(None, time.sleep, 0.02)
        return order_id

    async def reminder() -> None:
        await clock.sleep(1000)
        fired.append(clock.now())

    async with trace(clock=clock, fixture=False, allow_empty=True) as t:
        r = asyncio.create_task(reminder())
        assert await slow_lookup("A-1") == "A-1"
        assert fired == []  # the clock held still while the tool ran
        await r
    assert t.tool_names == ["slow_lookup"]
    assert fired == [clock.start + 1000]


# ---------------------------------------------------------------- overlapping and concurrent scopes


def _restored(loop: asyncio.AbstractEventLoop) -> None:
    import time_machine

    assert "time" not in vars(loop)
    assert time.sleep.__name__ == "sleep"
    assert time_machine.traveller_stack == []
    assert datetime.now(UTC).year > 2020


async def test_overlapping_wall_scopes_exit_out_of_order_and_each_reads_its_own_clock() -> None:
    from viewportai.evals import trace

    a = simulated_clock("2001-01-01T00:00:00Z")
    b = simulated_clock("2002-06-01T00:00:00Z")
    gate_a, gate_b = asyncio.Event(), asyncio.Event()
    a_inside = asyncio.Event()

    async def scope(clock: SimulatedClock, gate: asyncio.Event, entered: asyncio.Event | None) -> list[str]:
        async with trace(clock=clock, fixture=False, allow_empty=True, instrument=False):
            if entered is not None:
                entered.set()
            seen = [datetime.now(UTC).isoformat()[:10]]
            await gate.wait()
            seen.append(datetime.fromtimestamp(time.time(), UTC).isoformat()[:10])
            return seen

    ta = asyncio.create_task(scope(a, gate_a, a_inside))
    await a_inside.wait()
    tb = asyncio.create_task(scope(b, gate_b, None))
    await asyncio.sleep(0)
    gate_a.set()
    assert await ta == ["2001-01-01", "2001-01-01"]
    assert datetime.now(UTC).year > 2020  # outside any scope: real time, even while b runs
    gate_b.set()
    assert await tb == ["2002-06-01", "2002-06-01"]
    _restored(asyncio.get_running_loop())


async def test_concurrent_wall_scopes_with_gather() -> None:
    clocks = [simulated_clock("2001-01-01T00:00:00Z"), simulated_clock("2003-03-03T00:00:00Z")]

    async def read(clock: SimulatedClock) -> list[str]:
        out: list[str] = []
        with clock.patched():
            for _ in range(3):
                out.append(datetime.now(UTC).isoformat()[:10])
                await asyncio.sleep(0)
        return out

    assert await asyncio.gather(*(read(c) for c in clocks)) == [["2001-01-01"] * 3, ["2003-03-03"] * 3]
    _restored(asyncio.get_running_loop())


async def test_timer_scopes_sharing_a_clock_exit_out_of_order() -> None:
    from viewportai.evals import trace

    clock = simulated_clock()
    first_done = asyncio.Event()

    async def first() -> None:
        async with trace(clock=clock, patch="timers", fixture=False, allow_empty=True, instrument=False):
            await asyncio.sleep(60)

    async def second() -> float:
        async with trace(clock=clock, patch="timers", fixture=False, allow_empty=True, instrument=False):
            await first_done.wait()
            t0 = time.perf_counter()
            await asyncio.sleep(3600)  # still simulated after the first scope ended
            await asyncio.to_thread(time.sleep, 3600)
            assert time.perf_counter() - t0 < 2
            return clock.now()

    task = asyncio.create_task(second())
    await first()
    first_done.set()
    assert await task >= clock.start + 7_200_000
    _restored(asyncio.get_running_loop())


async def test_timer_scopes_on_different_clocks_are_refused_on_one_loop() -> None:
    from viewportai.evals import trace

    a, b = simulated_clock(), simulated_clock()
    entered = asyncio.Event()
    release = asyncio.Event()

    async def hold() -> None:
        async with trace(clock=a, patch="timers", fixture=False, allow_empty=True, instrument=False):
            entered.set()
            await release.wait()

    task = asyncio.create_task(hold())
    await entered.wait()
    with pytest.raises(ViewportError) as err:
        async with trace(clock=b, patch="timers", fixture=False, allow_empty=True, instrument=False):
            pass
    assert err.value.code == "evals.clock_unsupported"
    release.set()
    await task
    _restored(asyncio.get_running_loop())


def test_wall_patching_without_time_machine_warns_once(monkeypatch: pytest.MonkeyPatch) -> None:
    import sys

    from viewportai.evals import clock as clock_module

    monkeypatch.setitem(sys.modules, "time_machine", None)
    monkeypatch.setattr(clock_module, "_warned_no_time_machine", False)
    c = simulated_clock("2001-01-01T00:00:00Z")
    with pytest.warns(RuntimeWarning, match="time-machine"), c.patched():
        assert datetime.now(UTC).year > 2020
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        with c.patched():
            pass


SLOW_WORKER = """
id: slow-worker
clock: { start: 2026-11-25T09:00:00Z }
allow_empty: true
input:
  script:
    - user: start the slow job
    - user: next
"""


@pytest.mark.parametrize("ms", [50, 200])
async def test_work_on_a_worker_thread_lands_in_the_episode_that_started_it(ms: int) -> None:
    """Windows CI flake (DBOS multi-episode case): the runner waited a fixed few milliseconds of real time for work on
    other threads, so an event from a slower thread slipped into the next episode. It now waits until no executor
    thread it started is running (a thread parked in a simulated ``time.sleep`` does not count)."""
    import threading

    from viewportai.core import span

    from viewportai.evals import CaseInput, RunOptions, arun_case, resolve_config
    from viewportai.evals._case.load import parse_case_file

    def slow() -> None:
        threading.Event().wait(ms / 1000)  # real work the clock cannot see (time.sleep here would follow the clock)
        with span({"type": "tool_call", "tool_name": "slow_job", "args": {}}) as s:
            s.set(result="done")

    background: list[asyncio.Future[None]] = []

    async def agent(inp: CaseInput) -> str:
        if inp.episode == 0:
            background.append(asyncio.ensure_future(asyncio.to_thread(slow)))  # not awaited: the episode returns first
            return "started"
        with span({"type": "tool_call", "tool_name": "next_step", "args": {}}) as s:
            s.set(result="ok")
        return "next"

    [lc] = parse_case_file(SLOW_WORKER, "evals/slow.yaml")
    v = await arun_case(lc, RunOptions(config=resolve_config(agent=agent), mode="live"))
    await asyncio.gather(*background)
    events = v["runs"][0]["trajectory"]["events"]
    episodes = {e["tool_name"]: e["episode_id"] for e in events if e["type"] == "tool_call"}
    assert episodes == {"slow_job": "ep_0", "next_step": "ep_1"}, (v["status"], v.get("error"), events)
