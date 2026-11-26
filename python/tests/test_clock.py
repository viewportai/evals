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
