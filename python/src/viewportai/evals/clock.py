"""Simulated time (DESIGN 20.4, 20.10). ``simulated_clock()`` is a core ``Clock`` whose time only moves when you
move it, or when nothing else can make progress:

.. code-block:: python

    clock = simulated_clock("2026-11-25T09:00:00Z")
    reminder = asyncio.create_task(send_reminder_in(clock, days=3))
    await clock.advance("3d")          # wakes every timer due on the way, one due time at a time
    await clock.idle()                 # or: jump to each next timer until nothing waits on the clock

Unlike core's ``FakeClock`` (which jumps straight to the target), a simulated clock wakes one due time at a time and
lets pending tasks run between wakes, so a timer set by a woken task inside the window also fires (trio's
``MockClock``, sinon's ``tickAsync``). Simultaneous timers wake in the order they were set.

**Safe auto-advance.** Time only jumps when nothing is busy: replay and live transports, core tool calls and
anything you wrap in ``clock.hold(awaitable)`` count as busy. ``max_simulated`` (default 30 days from the start)
stops a runaway interval with ``evals.simulated_time_exceeded``.

**Patching** (``with clock.patched(timers=...)``): the running event loop's ``loop.time()`` follows the clock when
``timers`` is on, so ``asyncio.sleep``, ``wait_for`` and ``call_later`` run on simulated time; ``time.time`` and
``datetime.now`` follow it through ``time-machine`` (optional extra ``viewport-evals[clock]``; without it wall
patching warns once and does nothing). Each global is replaced once while any scope needs it and put back exactly
when the last one ends. Wall reads and worker-thread ``time.sleep`` dispatch to the clock of the current context
(``asyncio.to_thread`` copies it), so concurrent scopes each read their own time and code outside any scope reads
real time. An event loop has one timeline, so ``timers`` scopes on one loop must share a clock; a second clock is
``evals.clock_unsupported``. uvloop is not supported.

**DBOS.** ``async with trace(clock=clock, patch="timers")`` runs DBOS workflows on simulated time: ``DBOS.sleep_async``
records its wake-up time with ``time.time()`` (time-machine) and waits with ``asyncio.sleep`` (the loop's time), so a
24-hour durable sleep takes milliseconds (tests/test_dbos.py). With ``patch="timers"``, ``time.sleep`` called from a
worker thread also waits on the simulated clock, so the sync ``DBOS.sleep`` (and any sync code run with
``asyncio.to_thread``) follows it too; on the event loop's own thread ``time.sleep`` stays real. Python only.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import heapq
import itertools
import math
import threading
import time
import warnings
from contextvars import ContextVar, Token
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Literal, TypeVar

from viewportai.core import iso_timestamp, parse_duration

from ._errors import ViewportEvalsError

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Generator

__all__ = ["DEFAULT_START", "ClockPatch", "SimulatedClock", "current_simulated_clock", "simulated_clock"]

ClockPatch = Literal["wall", "timers", False]
"""What ``trace(clock=...)`` patches: ``"wall"`` (default: time-machine wall clock reads), ``"timers"`` (also the
event loop's time, so ``asyncio.sleep`` and friends follow), or ``False`` (nothing)."""

T = TypeVar("T")

_REAL_SLEEP = time.sleep
"""``time.sleep`` before any patch: the clock's own real-time waits use it."""

DEFAULT_START = 1767225600000.0
"""2026-01-01T00:00:00.000Z, core's ``FakeClock`` epoch."""
DEFAULT_MAX_SIMULATED = "30d"
_EPSILON_MS = 1e-3


def _to_ms(at: float | str | datetime) -> float:
    if isinstance(at, datetime):
        dt = at if at.tzinfo is not None else at.replace(tzinfo=UTC)
        return dt.timestamp() * 1000
    if isinstance(at, str):
        return datetime.fromisoformat(at.replace("Z", "+00:00")).timestamp() * 1000
    return float(at)


def _duration(by: float | str) -> float:
    ms = parse_duration(by) if isinstance(by, str) else float(by)
    if not ms >= 0:
        raise ValueError(f"advance needs a non-negative duration, got {by!r}")
    return ms


class SimulatedClock:
    """A core ``Clock`` on simulated time. Build with ``simulated_clock()``."""

    def __init__(
        self, start: float | str | datetime | None = None, *, max_simulated: float | str = DEFAULT_MAX_SIMULATED
    ) -> None:
        self._ms = _to_ms(start) if start is not None else DEFAULT_START
        self.start = self._ms
        self.max_simulated = _duration(max_simulated)
        self._seq = itertools.count()
        self._sleepers: list[tuple[float, int, asyncio.Future[None]]] = []
        self._busy = 0
        self._driving = 0

    # ---------------------------------------------------------------- Clock

    def now(self) -> float:
        """Epoch milliseconds of simulated time."""
        return self._ms

    def iso(self) -> str:
        return iso_timestamp(self._ms)

    async def sleep(self, ms: float) -> None:
        """Return after ``ms`` milliseconds of simulated time. Cancel by cancelling the task."""
        if not ms >= 0:
            raise ValueError(f"sleep needs a non-negative number of milliseconds, got {ms!r}")
        if ms == 0:
            await asyncio.sleep(0)
            return
        fut: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        heapq.heappush(self._sleepers, (self._ms + ms, next(self._seq), fut))
        try:
            await fut
        finally:
            if not fut.done():
                fut.cancel()

    @property
    def pending(self) -> int:
        """Timers waiting on this clock (cancelled ones excluded)."""
        return sum(1 for _, _, f in self._sleepers if not f.done())

    # ---------------------------------------------------------------- busy

    @property
    def busy(self) -> bool:
        return self._busy > 0

    @property
    def threads_busy(self) -> int:
        """Executor threads (``asyncio.to_thread``, ``run_in_executor``) started from a loop whose timers follow this
        clock and running now. A thread waiting in a simulated ``time.sleep`` does not count."""
        with _lock:
            entries = [e for e in _loops.values() if e.clock is self]
        return sum(e.threads_busy for e in entries)

    @contextlib.contextmanager
    def busy_scope(self) -> Generator[None]:
        """Mark real work in progress: auto-advance waits until it ends."""
        self._busy += 1
        try:
            yield
        finally:
            self._busy -= 1

    def enter_busy(self) -> Callable[[], None]:
        """Mark real work in progress until the returned function is called; auto-advance waits meanwhile."""
        self._busy += 1
        done = [False]

        def release() -> None:
            if not done[0]:
                done[0] = True
                self._busy -= 1

        return release

    async def hold(self, aw: Awaitable[T]) -> T:
        """Await ``aw`` while holding the clock still (for work the clock cannot see, such as real I/O)."""
        with self.busy_scope():
            return await aw

    # ---------------------------------------------------------------- moving time

    def _next_due(self) -> float | None:
        while self._sleepers and self._sleepers[0][2].done():
            heapq.heappop(self._sleepers)
        dues = [self._sleepers[0][0]] if self._sleepers else []
        for entry in list(_loops.values()):
            if entry.clock is not self:
                continue
            loop: Any = entry.loop
            scheduled = [h for h in getattr(loop, "_scheduled", []) if not h.cancelled()]
            if scheduled:
                when = min(h.when() for h in scheduled)
                ms = when * 1000
                while ms / 1000 <= when:  # asyncio runs a handle only when its time is strictly below now
                    ms = math.nextafter(ms, math.inf)
                dues.append(ms)
        return min(dues) if dues else None

    def _wake(self, due: float) -> None:
        """Move to ``due`` and wake every timer due at exactly that time, in the order they were set."""
        self._move(max(self._ms, due))
        while self._sleepers and self._sleepers[0][0] <= self._ms:
            _, _, fut = heapq.heappop(self._sleepers)
            if not fut.done():
                fut.set_result(None)

    async def _settle(self) -> None:
        """Let every ready task run until the loop has nothing left to do right now."""
        loop = asyncio.get_running_loop()
        for _ in range(10_000):
            await asyncio.sleep(0)
            ready = getattr(loop, "_ready", None)
            if ready is not None and len(ready) <= 1:
                await asyncio.sleep(0)
                if len(ready) == 0:
                    return
            elif ready is None:
                return

    def _check_budget(self, to: float) -> None:
        if to - self.start > self.max_simulated:
            raise ViewportEvalsError(
                "evals.simulated_time_exceeded",
                f"simulated time would pass max_simulated ({self.max_simulated:g} ms after "
                f"{iso_timestamp(self.start)}); a timer keeps re-arming. Raise max_simulated or stop the interval",
            )

    async def advance(self, by: float | str, *, settle: Callable[[], Awaitable[None]] | None = None) -> None:
        """Move time forward by ``by`` (``"2d"`` or milliseconds), waking each due time in order and letting tasks
        run between wakes. A timer set inside the window by a woken task fires too, if it is due in the window.
        ``settle``, when given, is awaited after each wake too (to wait for work on other threads)."""
        target = self._ms + _duration(by)
        await self._run_to(target, settle)

    async def run_until(self, at: float | str | datetime) -> None:
        """``advance`` to an instant (ISO 8601 or epoch milliseconds). An instant in the past does nothing."""
        target = _to_ms(at)
        if target > self._ms:
            await self._run_to(target)

    async def _run_to(self, target: float, settle: Callable[[], Awaitable[None]] | None = None) -> None:
        # Time is driven explicitly here: auto-advance (trace's Driver) must not wake timers meanwhile, or a timer it
        # woke could still be waiting to run when this moves past it.
        self._driving += 1
        try:
            await self._run_to_target(target, settle)
        finally:
            self._driving -= 1

    async def _run_to_target(self, target: float, settle: Callable[[], Awaitable[None]] | None) -> None:
        await self._settle()
        while True:
            due = self._next_due()
            # A loop timer's due time sits a hair past its float ``when`` (see _next_due): one due at the target counts.
            if due is None or due > target + _EPSILON_MS:
                break
            self._wake(due)
            await self._settle()
            if settle is not None:
                await settle()
        self._move(max(self._ms, target))
        await self._settle()

    async def idle(self) -> None:
        """Auto-advance: whenever nothing is busy, jump to the next timer, until nothing waits on the clock.
        Raises ``evals.simulated_time_exceeded`` past ``max_simulated``."""
        while True:
            await self._settle()
            if self._busy or self._driving:
                # Real work in flight, or advance()/run_until() moving time: wait on real time, off the loop's
                # (possibly simulated) timers.
                await asyncio.get_running_loop().run_in_executor(None, _REAL_SLEEP, 0.001)
                continue
            due = self._next_due()
            if due is None:
                return
            self._check_budget(due)
            self._wake(due)

    def next_due(self) -> float | None:
        """When the next timer on this clock (or on a patched loop) is due, in epoch milliseconds; None when nothing
        waits."""
        return self._next_due()

    async def settle(self) -> None:
        """Let every ready task run until the event loop has nothing left to do right now."""
        await self._settle()

    def set(self, at: float | str | datetime) -> None:
        """Jump without waking anything (setup before timers exist). Use ``advance``/``run_until`` to wake."""
        self._move(_to_ms(at))

    def _move(self, ms: float) -> None:
        self._ms = ms

    # ---------------------------------------------------------------- patching

    @contextlib.contextmanager
    def patched(self, *, timers: bool = False, wall: bool = True) -> Generator[SimulatedClock]:
        """Make code that does not take a Clock follow simulated time inside the block.

        ``wall``: ``time.time``, ``datetime.now`` and friends through ``time-machine`` when it is installed, for code
        in this context. ``timers``: the running event loop's ``loop.time()``, so ``asyncio.sleep``, ``wait_for`` and
        ``call_later`` wait on simulated time, and ``time.sleep`` on worker threads started from this context."""
        with contextlib.ExitStack() as stack:
            if wall:
                stack.enter_context(_wall_patch())
            loop = stack.enter_context(_loop_patch(self)) if timers else None
            active = _Patch(self, wall=wall, timers=timers, loop=loop)
            token = _patch.set(active)
            try:
                yield self
            finally:
                active.live = False
                with contextlib.suppress(ValueError):  # exited from another context: `live` already retired it
                    _patch.reset(token)


# ---------------------------------------------------------------- process-global patches, refcounted


class _Patch:
    """One live ``patched()`` scope, as the current context sees it."""

    __slots__ = ("clock", "live", "loop", "timers", "wall")

    def __init__(
        self, clock: SimulatedClock, *, wall: bool, timers: bool, loop: asyncio.AbstractEventLoop | None
    ) -> None:
        self.clock = clock
        self.wall = wall
        self.timers = timers
        self.loop = loop
        self.live = True


_patch: ContextVar[_Patch | None] = ContextVar("viewportai.evals.clock_patch", default=None)
_lock = threading.Lock()
_wall: dict[str, Any] = {"refs": 0, "travel": None}
_warned_no_time_machine = False


def _following(kind: Literal["wall", "timers"]) -> _Patch | None:
    p = _patch.get()
    return p if p is not None and p.live and getattr(p, kind) else None


@contextlib.contextmanager
def _wall_patch() -> Generator[None]:
    """One time-machine traveller while any wall scope lives; every read dispatches to the current context's clock."""
    global _warned_no_time_machine  # noqa: PLW0603 - warn once per process
    try:
        import time_machine  # type: ignore[import-not-found, unused-ignore]  # noqa: PLC0415 - optional extra
    except ImportError:
        if not _warned_no_time_machine:
            _warned_no_time_machine = True
            warnings.warn(
                "wall-clock patching needs time-machine (pip install 'viewport-evals[clock]'); time.time and "
                "datetime.now stay real",
                RuntimeWarning,
                stacklevel=4,
            )
        yield
        return
    real_ns = time_machine.escape_hatch.time.time_ns

    def time_ns() -> int:
        p = _following("wall")
        return round(p.clock.now() * 1_000_000) if p is not None else int(real_ns())

    with _lock:
        if _wall["refs"] == 0:
            travel = time_machine.travel(0, tick=False)
            traveller: Any = travel.start()
            # time-machine reads the top traveller's time_ns (time() on releases before 3); answer per context.
            traveller.time_ns = time_ns
            if hasattr(traveller, "time"):
                traveller.time = lambda: time_ns() / 1e9
            _wall["travel"] = travel
        _wall["refs"] += 1
    try:
        yield
    finally:
        with _lock:
            _wall["refs"] -= 1
            if _wall["refs"] == 0:
                _wall.pop("travel").stop()
                _wall["travel"] = None


class _LoopPatch:
    """A loop whose ``time()`` follows one clock, shared by every timers scope on that loop."""

    def __init__(self, loop: asyncio.AbstractEventLoop, clock: SimulatedClock) -> None:
        self.loop = loop
        self.clock = clock
        self.refs = 0
        self.thread = threading.get_ident()
        self.pending: set[concurrent.futures.Future[None]] = set()
        self.own_time = "time" in vars(loop)
        self.original = loop.time
        loop.time = lambda: clock.now() / 1000  # type: ignore[method-assign]
        # Executor work started from this loop (``asyncio.to_thread``, ``run_in_executor``: a durable workflow's
        # database calls and sync steps) runs where the clock cannot see it. Count the threads running it, so settling
        # waits for them instead of for a fixed slice of real time; a thread parked in a simulated ``time.sleep``
        # waits on the clock and does not count.
        self.running: dict[int, int] = {}
        self.parked: set[int] = set()
        self.own_executor = "run_in_executor" in vars(loop)
        self.original_executor = loop.run_in_executor
        loop.run_in_executor = self._run_in_executor  # type: ignore[method-assign,assignment]

    def _run_in_executor(self, executor: Any, func: Any, *args: Any) -> asyncio.Future[Any]:
        if func is _REAL_SLEEP:  # the clock's own real-time waits
            return self.original_executor(executor, func, *args)

        def tracked() -> Any:
            me = threading.get_ident()
            with _lock:
                self.running[me] = self.running.get(me, 0) + 1
            try:
                return func(*args)
            finally:
                with _lock:
                    left = self.running[me] - 1
                    if left:
                        self.running[me] = left
                    else:
                        del self.running[me]

        return self.original_executor(executor, tracked)

    @property
    def threads_busy(self) -> int:
        """Executor threads from this loop running now, not counting those parked on the simulated clock."""
        with _lock:
            return sum(1 for t in self.running if t not in self.parked)

    def close(self) -> None:
        for waiting in list(self.pending):
            waiting.cancel()
        if self.own_time:
            self.loop.time = self.original  # type: ignore[method-assign]
        else:
            del self.loop.time
        if self.own_executor:
            self.loop.run_in_executor = self.original_executor  # type: ignore[method-assign]
        else:
            del self.loop.run_in_executor


_loops: dict[asyncio.AbstractEventLoop, _LoopPatch] = {}
_sleep_refs = [0]


def _simulated_sleep(seconds: float) -> None:
    """``time.sleep`` from a worker thread waits on the simulated clock of its context (a sync ``DBOS.sleep``, a sync
    agent's backoff). On the event loop's own thread, or outside a timers scope, it stays real."""
    p = _following("timers")
    entry = _loops.get(p.loop) if p is not None and p.loop is not None else None
    if entry is None or threading.get_ident() == entry.thread or entry.loop.is_closed():
        _REAL_SLEEP(seconds)
        return
    me = threading.get_ident()
    with _lock:
        entry.parked.add(me)  # waits on the clock now: settling need not wait for this thread
    waiting = asyncio.run_coroutine_threadsafe(entry.clock.sleep(max(0.0, seconds) * 1000), entry.loop)
    entry.pending.add(waiting)
    try:
        waiting.result()
    except concurrent.futures.CancelledError:
        return  # the scope ended while this thread slept: let it go on
    finally:
        entry.pending.discard(waiting)
        with _lock:
            entry.parked.discard(me)


@contextlib.contextmanager
def _loop_patch(clock: SimulatedClock) -> Generator[asyncio.AbstractEventLoop]:
    loop = asyncio.get_running_loop()
    if type(loop).__module__.startswith("uvloop"):
        raise ViewportEvalsError("evals.clock_unsupported", "simulated timers do not support uvloop")
    with _lock:
        entry = _loops.get(loop)
        if entry is not None and entry.clock is not clock:
            raise ViewportEvalsError(
                "evals.clock_unsupported",
                "another simulated clock already drives this event loop's timers: an event loop has one timeline, "
                "so concurrent patch='timers' scopes must share a clock (or run one at a time)",
            )
        if entry is None:
            entry = _loops[loop] = _LoopPatch(loop, clock)
        entry.refs += 1
        if _sleep_refs[0] == 0:
            time.sleep = _simulated_sleep  # type: ignore[assignment]
        _sleep_refs[0] += 1
    try:
        yield loop
    finally:
        with _lock:
            _sleep_refs[0] -= 1
            if _sleep_refs[0] == 0:
                time.sleep = _REAL_SLEEP
            entry.refs -= 1
            if entry.refs == 0:
                del _loops[loop]
                entry.close()


def simulated_clock(
    start: float | str | datetime | None = None, *, max_simulated: float | str = DEFAULT_MAX_SIMULATED
) -> SimulatedClock:
    """A Clock on simulated time, starting at ``start`` (ISO 8601, epoch milliseconds or a datetime; default
    2026-01-01T00:00:00Z)."""
    return SimulatedClock(start, max_simulated=max_simulated)


# ---------------------------------------------------------------- running code on a simulated clock

_current: ContextVar[SimulatedClock | None] = ContextVar("viewportai.evals.simulated_clock", default=None)


def current_simulated_clock() -> SimulatedClock | None:
    """The simulated clock the current ``trace()`` runs on, if any."""
    return _current.get()


@contextlib.contextmanager
def hold_if_simulated() -> Generator[None]:
    """Hold the current simulated clock still for the block (real I/O). Nothing outside a simulated scope."""
    clock = _current.get()
    if clock is None:
        yield
        return
    with clock.busy_scope():
        yield


async def wall_sleep(ms: float) -> None:
    """Sleep ``ms`` milliseconds of real time, whatever the event loop's clock says (a patched ``loop.time`` makes
    ``asyncio.sleep`` simulated). A deadline in a simulated run uses this. Cancel by cancelling the task."""
    loop = asyncio.get_running_loop()
    fut: asyncio.Future[None] = loop.create_future()

    def fire() -> None:
        if not loop.is_closed():
            loop.call_soon_threadsafe(lambda: None if fut.done() else fut.set_result(None))

    timer = threading.Timer(max(0.0, ms) / 1000, fire)
    timer.daemon = True
    timer.start()
    try:
        await fut
    finally:
        timer.cancel()


class _ToolBusySink:
    """A sink that holds the clock still while a core tool call runs (span start to span end)."""

    def __init__(self, clock: SimulatedClock) -> None:
        self.clock = clock
        self.open: dict[str, Callable[[], None]] = {}

    def start(self, event: Any) -> None:
        if getattr(event, "type", None) == "tool_call" and getattr(event, "id", None):
            self.open[event.id] = self.clock.enter_busy()

    def emit(self, event: Any) -> None:
        if getattr(event, "type", None) == "tool_call" and getattr(event, "id", None):
            release = self.open.pop(event.id, None)
            if release is not None:
                release()


class Driver:
    """Runs a simulated clock under a block of async code: auto-advance in a background task, the clock in scope for
    the replay transport, core tool calls holding it still, and the chosen patches. Used by ``trace(clock=...)``."""

    def __init__(self, clock: SimulatedClock, patch: ClockPatch = "wall", *, auto: bool = True) -> None:
        self.clock = clock
        self.patch = patch
        self.auto = auto
        """Auto-advance in the background. Off, time moves only through ``advance``/``run_until`` (script cases)."""
        self.error: BaseException | None = None
        self._stack = contextlib.ExitStack()
        self._task: asyncio.Task[None] | None = None
        self._body: asyncio.Task[Any] | None = None
        self._token: Token[SimulatedClock | None] | None = None
        self.sink = _ToolBusySink(clock)
        self._closed = False

    def start(self) -> None:
        self._token = _current.set(self.clock)
        if self.patch is not False:
            self._stack.enter_context(self.clock.patched(timers=self.patch == "timers"))
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return  # a sync block: no auto-advance; move time with advance()/run_until() from async code
        if not self.auto:
            return
        self._body = asyncio.current_task()
        self._task = asyncio.ensure_future(self._advance())

    async def _advance(self) -> None:
        loop = asyncio.get_running_loop()
        try:
            while True:
                await self.clock.idle()
                await loop.run_in_executor(None, _REAL_SLEEP, 0.001)  # wait on real time for whatever runs next
        except asyncio.CancelledError:
            raise
        except BaseException as err:
            self.error = err
            if self._body is not None:
                self._body.cancel()

    def stop_sync(self) -> None:
        """Stop auto-advance without awaiting (a sync ``with`` block)."""
        if self._task is not None and not self._task.done():
            self._task.cancel()
        self.close()

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            if self.error is not None and self._body is not None:
                self._body.uncancel()
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._stack.close()
        if self._token is not None:
            _current.reset(self._token)
            self._token = None
