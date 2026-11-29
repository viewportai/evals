"""``trace()``: run agent code, capture everything it does, and assert on it.

.. code-block:: python

    with trace() as t:
        reply = support_agent.run("My order A-1001 arrived damaged.")
    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))

Capture is ambient: adapters and core tools emit events into core's sink and this scope collects them. Model
traffic is recorded to and replayed from the current test's fixture (DESIGN 6), so in-code tests run offline in CI.
Outside a test (no fixture target) nothing is recorded. Works as ``with`` and ``async with``.
"""

from __future__ import annotations

import os
import re
import time
import unicodedata
from contextlib import ExitStack
from contextvars import ContextVar, Token
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, cast

from viewportai.core import (
    SYSTEM_CLOCK,
    AgentEvent,
    ApprovalEvent,
    Clock,
    ErrorInfo,
    Event,
    IdGenerator,
    Judge,
    ModelCallEvent,
    SinkLike,
    SkillLoadEvent,
    SpecError,
    ToolCallEvent,
    Trajectory,
    TrajectoryRecorder,
    compile_matcher,
    iso_timestamp,
    to_json_value,
    with_sink,
)
from viewportai.core._sink import InScope, current_scope  # pyright: ignore[reportPrivateUsage]

from ._case.validate import expect_issues
from ._dedupe import dedupe_events
from ._diff import TrajectoryDiff, trajectory_diff
from ._errors import FixtureError, ViewportEvalsError
from ._expect.evaluate import EvalContext, aevaluate, run_sync
from ._expect.plugins import AssertionPlugin, registered_assertions
from ._expect.sequence import name_matches
from ._fixture import FIXTURE_SCHEMA_URL, Fixture, FixtureStore, file_fixture_store
from ._generated import VERSION
from ._instrument import InstrumentOption, instrument, instrument_scope
from ._invariants.evaluate import Violation, assert_invariants, find_violations
from ._invariants.load import ResolveResult, invariant_list, resolve_expect_invariants
from ._messages import msg
from ._paths import to_posix
from ._pricing import ModelPrice, PriceTable, merge_prices, trajectory_cost
from ._replay import ReplaySession, blocked_targets, mask_trajectory, replay_scope
from ._run.runner import default_mode
from ._trajectory import approval_requests, gated_events, latency_ms, token_totals, within
from .clock import ClockPatch, Driver, SimulatedClock

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence
    from types import TracebackType

    from ._config import Mode, ReplayOptions
    from ._expect.result import AssertionResult
    from ._replay._types import ReplayMode

# ---------------------------------------------------------------- fixture targets (set by the pytest plugin)


@dataclass(slots=True)
class TraceFixtureTarget:
    """Where in-code traces record: one fixture file per test. Several traces in one test are runs 0, 1, 2..."""

    path: str
    id: str
    runs: int = 0


_target: ContextVar[TraceFixtureTarget | None] = ContextVar("viewportai.evals.trace_fixture", default=None)


class trace_fixture:
    """Make ``trace()`` scopes inside the block record to and replay from ``path``."""

    def __init__(self, path: str, id: str) -> None:
        self.target = TraceFixtureTarget(to_posix(path), id)
        self._token: Token[TraceFixtureTarget | None] | None = None

    def __enter__(self) -> TraceFixtureTarget:
        self._token = _target.set(self.target)
        return self.target

    def __exit__(self, *_exc: object) -> None:
        if self._token is not None:
            _target.reset(self._token)
            self._token = None


def current_trace_fixture() -> TraceFixtureTarget | None:
    return _target.get()


def slug(name: str) -> str:
    """``refunds a damaged order`` -> ``refunds-a-damaged-order``. Identical to TypeScript's ``slug``."""
    s = unicodedata.normalize("NFKD", name)
    s = re.sub("[̀-ͯ]", "", s).lower()
    s = re.sub(r"[^a-z0-9._-]+", "-", s)
    s = re.sub(r"^[-.]+|[-.]+$", "", s)
    return s[:120] or "test"


# ---------------------------------------------------------------- results


class Check:
    """The outcome of ``t.called(...)``, ``t.meets(...)`` or ``t.upholds(...)``: truthy when it passed; ``repr``
    explains why not, so a plain ``assert`` prints the reason.

    ``message`` lists failed assertions (``name: message``), or ``passed``, then one ``note name: note`` line per
    note, so a passing check that checked nothing (an invariant whose ``each`` matched no event) says so.
    """

    __slots__ = ("assertions", "message", "passed")

    def __init__(self, assertions: list[AssertionResult]) -> None:
        self.assertions = assertions
        self.passed = all(a["passed"] for a in assertions)
        bad = [a for a in assertions if not a["passed"]]
        head = [f"{a['name']}: {a['message']}" for a in bad] if bad else ["passed"]
        self.message = "\n".join([*head, *self._notes()])

    def _notes(self) -> list[str]:
        return [f"note {a['name']}: {a['note']}" for a in self.assertions if a.get("note") is not None]

    def __bool__(self) -> bool:
        return self.passed

    def __repr__(self) -> str:
        if not self.passed:
            return self.message
        return "; ".join([f"<Check passed ({len(self.assertions)} assertions)>", *self._notes()])


@dataclass(frozen=True, slots=True)
class TraceUsage:
    """Aggregate usage. ``cost_usd`` raises ``evals.unpriced_model`` rather than return a wrong number."""

    tokens: int
    input_tokens: int
    output_tokens: int
    _trajectory: Mapping[str, Any] = field(repr=False)
    _prices: PriceTable = field(repr=False)

    @property
    def cost_usd(self) -> float:
        cost = trajectory_cost(self._trajectory, self._prices)
        if cost.unpriced:
            raise ViewportEvalsError(
                "evals.unpriced_model", msg("budget.unpriced", {"names": ", ".join(cost.unpriced)})
            )
        return cost.usd


_SESSION_MODE: dict[str, ReplayMode | None] = {
    "replay": "replay",
    "rescore": "replay",
    "auto": "auto",
    "record": "record",
    "live": None,
}

_MISSING: Any = object()


class Trace:
    """A captured trajectory plus the query helpers tests use. Exposes every Trajectory field. Inside the block
    ``events`` is live and ``output`` may be set; after the block everything is final."""

    def __init__(
        self,
        *,
        sink: SinkLike | None = None,
        fixture: str | bool | None = None,
        mode: Mode | None = None,
        instrument: InstrumentOption = "auto",
        pricing: Mapping[str, ModelPrice] | None = None,
        judge: Judge | Mapping[str, Judge] | None = None,
        allow_empty: bool = False,
        input: object = _MISSING,
        clock: Clock | None = None,
        ids: IdGenerator | None = None,
        store: FixtureStore | None = None,
        trajectory: Mapping[str, Any] | Trajectory | None = None,
        patch: ClockPatch = "wall",
        replay: ReplayOptions | None = None,
        assertions: Mapping[str, AssertionPlugin] | None = None,
    ) -> None:
        self._sink = sink
        self._fixture_opt = fixture
        self._mode = mode
        self._instrument = instrument
        self._prices = merge_prices(pricing)
        self._judge = judge
        self._assertions = assertions
        self._allow_empty = allow_empty
        self._input = input
        self._clock = clock
        self._patch: ClockPatch = patch
        self._replay = replay
        self._driver: Driver | None = None
        self._wall: list[float] = []
        self._wall_start = 0.0
        self._ids = ids
        self._store = store or file_fixture_store
        self._recorder: TrajectoryRecorder | None = None
        self._final: dict[str, Any] | None = (
            cast("dict[str, Any]", to_json_value(trajectory)) if trajectory is not None else None
        )
        self._scopes = ExitStack()
        self._session: ReplaySession | None = None
        self._target: TraceFixtureTarget | None = None
        self._index = 0
        self._fixture: Fixture | None = None
        self._missing_fixture = False
        self.output: Any = None
        """The agent's answer: set it inside the block, or a framework adapter reports it."""

    # ---------------------------------------------------------------- scope

    def _resolve_target(self) -> TraceFixtureTarget | None:
        f = self._fixture_opt
        if f is False:
            return None
        if isinstance(f, str):
            path = to_posix(f)
            return TraceFixtureTarget(path, slug(re.sub(r"\.fixture\.json$", "", path.rsplit("/", 1)[-1]) or "trace"))
        return current_trace_fixture()

    def __enter__(self) -> Trace:
        if self._recorder is not None or self._final is not None:
            raise ViewportEvalsError("evals.config_invalid", "a Trace can be entered once")
        active = instrument(self._instrument)
        mode: Mode = self._mode or default_mode()  # pyright: ignore[reportAssignmentType]
        self._target = self._resolve_target()
        session_mode = _SESSION_MODE[mode] if self._target else None
        if self._target is not None and session_mode is not None:
            self._index = self._target.runs
            self._target.runs += 1
            if session_mode != "record":
                self._fixture = self._store.read(self._target.path)
            runs: list[Mapping[str, Any]] = (self._fixture or {}).get("runs") or []
            run = runs[self._index] if self._index < len(runs) else None
            # A missing fixture only matters if the scope calls a model: scripted or fake models need none.
            self._missing_fixture = session_mode == "replay" and (run is None or "exchanges" not in run)
            r = self._replay
            self._session = ReplaySession(
                mode=session_mode,
                exchanges=(run or {}).get("exchanges") or [],
                hosts=r.hosts if r else (),
                allow_hosts=r.allow_hosts if r else (),
                ignore=r.ignore if r else (),
                redact=r.redact if r else None,
            )
        self._recorder = (
            TrajectoryRecorder(clock=self._clock, ids=self._ids)
            if self._input is _MISSING
            else TrajectoryRecorder(input=self._input, clock=self._clock, ids=self._ids)
        )

        # Each scope is built from the scope entered before it, so they nest instead of replacing each other. One
        # ExitStack holds them: every scope exits even when another's exit raises, and a failed enter unwinds the
        # scopes entered before it instead of leaving them installed.
        def enter(make: Callable[[], Any]) -> None:
            self._scopes.enter_context(make())

        try:
            self._enter_scopes(enter, active)
        except BaseException:
            self._driver = None
            self._scopes.close()
            raise
        return self

    def _enter_scopes(self, enter: Callable[[Callable[[], Any]], None], active: Sequence[str]) -> None:
        assert self._recorder is not None
        clock = self._clock
        if isinstance(clock, SimulatedClock):
            self._driver = Driver(clock, self._patch)
            self._wall_start = time.perf_counter()
            enter(lambda: InScope(replace(current_scope(), clock=clock)))
            # Simulated runs keep each event's real elapsed time next to its simulated timestamp.
            enter(
                lambda: with_sink(lambda _e: self._wall.append(round((time.perf_counter() - self._wall_start) * 1000)))
            )
            driver = self._driver
            enter(lambda: with_sink(driver.sink))
        recorder = self._recorder
        enter(lambda: instrument_scope(active))
        enter(lambda: with_sink(recorder))
        if self._sink is not None:
            user_sink = self._sink
            enter(lambda: with_sink(user_sink))
        if self._session is not None:
            session = self._session
            enter(lambda: replay_scope(session))
        if self._driver is not None:
            self._driver.start()

    def __exit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        try:
            if self._driver is not None:
                self._driver.stop_sync()
        finally:
            self._scopes.__exit__(exc_type, exc, tb)
        assert self._recorder is not None
        if self._driver is not None and self._driver.error is not None:
            exc = self._driver.error
        output = self.output if self.output is not None else _MISSING
        t = (
            self._recorder.finish(error=exc)
            if exc is not None
            else (self._recorder.finish(output=output) if output is not _MISSING else self._recorder.finish())
        )
        data = cast("dict[str, Any]", to_json_value(t))
        if self._driver is not None:
            events: list[dict[str, Any]] = data["events"]
            for i, e in enumerate(events):
                if i < len(self._wall):
                    e["attributes"] = {**(e.get("attributes") or {}), "viewport.evals.wall_ms": self._wall[i]}
            data["attributes"] = {**(data.get("attributes") or {}), "viewport.evals.clock": "simulated"}
        data["events"] = dedupe_events(data["events"])
        self._final = data
        if self._session is not None and self._session.blocked:
            raise ViewportEvalsError(
                "evals.replay_blocked",
                msg("verdict.replay_blocked", {"targets": blocked_targets(self._session.blocked)}),
            )
        if self._session is not None and self._session.misses:
            if self._missing_fixture and self._target is not None:
                raise FixtureError("evals.fixture_missing", msg("verdict.fixture_missing", {"path": self._target.path}))
            if exc is None:
                raise ViewportEvalsError(
                    "evals.recording_miss", msg("verdict.recording_miss", {"diff": self._session.misses[0].message})
                )
        elif (
            self._target is not None
            and self._session is not None
            and (self._session.mode == "record" or self._session.recorded_count > 0)
        ):
            self._write_fixture(data)

    async def __aenter__(self) -> Trace:
        return self.__enter__()

    async def __aexit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        if self._driver is not None:
            await self._driver.stop()
            if self._driver.error is not None:
                # The clock stopped the block (a runaway timer): report that instead of the cancellation.
                self.__exit__(type(self._driver.error), self._driver.error, None)
                raise self._driver.error from None
        self.__exit__(exc_type, exc, tb)

    def _write_fixture(self, data: dict[str, Any]) -> None:
        assert self._target is not None
        assert self._session is not None
        base: Fixture = self._fixture or self._store.read(self._target.path) or {"id": self._target.id, "runs": []}
        runs: list[Any] = list(base.get("runs") or [])
        while len(runs) <= self._index:
            runs.append(None)
        hook = self._replay.redact_trajectory if self._replay else None
        runs[self._index] = {"exchanges": list(self._session.exchanges), "trajectory": mask_trajectory(data, hook)}
        self._store.write(
            self._target.path,
            {
                **base,
                "$schema": FIXTURE_SCHEMA_URL,
                "id": self._target.id,
                "recorded_at": iso_timestamp((self._clock or SYSTEM_CLOCK).now()),
                "recorder": {"package": "viewport-evals", "version": VERSION, "language": "python"},
                "runs": [r if r is not None else {"trajectory": {"events": []}} for r in runs],
            },
        )

    # ---------------------------------------------------------------- data

    def _data(self) -> dict[str, Any]:
        if self._final is not None:
            return self._final
        if self._recorder is None:
            return {"events": []}
        live = cast("dict[str, Any]", to_json_value(self._recorder.finish()))
        return live

    def to_trajectory(self) -> Trajectory:
        """The plain trajectory (trajectory/v1) as core's model."""
        return Trajectory.model_validate(self._data())

    def to_json(self) -> dict[str, Any]:
        """The trajectory as plain JSON data."""
        return self._data()

    @property
    def events(self) -> list[Event]:
        return list(self.to_trajectory().events)

    @property
    def error(self) -> ErrorInfo | None:
        e = self._data().get("error")
        return ErrorInfo.model_validate(e) if e is not None else None

    @property
    def id(self) -> str | None:
        v: str | None = self._data().get("id")
        return v

    @property
    def latency_ms(self) -> float:
        return latency_ms(self._data())

    @property
    def tool_calls(self) -> list[ToolCallEvent]:
        return self.to_trajectory().tool_calls()

    @property
    def tool_names(self) -> list[str]:
        return [c.tool_name for c in self.tool_calls]

    @property
    def model_calls(self) -> list[ModelCallEvent]:
        return self.to_trajectory().model_calls()

    @property
    def approvals(self) -> list[ApprovalEvent]:
        """Human approvals (``decision: ask``), once per approval, each as its latest event."""
        return [ApprovalEvent.model_validate(r.event) for r in approval_requests(self._data())]

    @property
    def gated(self) -> list[ApprovalEvent]:
        """Every policy outcome: each approval event (``allow``, ``ask`` and ``deny`` alike)."""
        return [ApprovalEvent.model_validate(a) for a in gated_events(self._data())]

    @property
    def skills(self) -> list[SkillLoadEvent]:
        """Skills that actually loaded."""
        loads = self.to_trajectory().events_of("skill_load")
        return [s for s in loads if s.status in (None, "loaded")]

    @property
    def agents(self) -> list[AgentEvent]:
        return self.to_trajectory().events_of("agent")

    @property
    def prices(self) -> PriceTable:
        """The bundled price table merged with ``trace(pricing=...)``: what budget checks and ``usage`` use."""
        return self._prices

    @property
    def usage(self) -> TraceUsage:
        d = self._data()
        tt = token_totals(d)
        return TraceUsage(tt.tokens, tt.input_tokens, tt.output_tokens, d, self._prices)

    def calls(self, tool: str, /) -> list[ToolCallEvent]:
        """Calls to one tool, or to every tool a glob names (``"mcp__crm__*"``)."""
        return [c for c in self.tool_calls if name_matches(tool, c.tool_name)]

    # ---------------------------------------------------------------- assertions

    def _guard(self) -> None:
        if self._allow_empty:
            return
        if any(e.get("type") in ("model_call", "tool_call") for e in self._data()["events"]):
            return
        raise ViewportEvalsError(
            "evals.nothing_captured",
            msg(
                "verdict.nothing_captured",
                {"hint": " Wrap your client, install an adapter, or pass allow_empty=True."},
            ),
        )

    def called(self, tool: str, /, args: Mapping[str, Any] | None = None, **kwargs: Any) -> Check:
        """Whether ``tool`` was called with arguments matching ``args`` / keyword arguments (Matchers; plain values
        match partially). Raises ``evals.nothing_captured`` when nothing was captured, so ``assert not t.called(x)``
        can never pass by accident. Sugar for ``t.meets({"tools": {"calls": [{"tool_name": tool, "args": ...}]}})``."""
        self._guard()
        pattern = {**(args or {}), **kwargs}
        spec: dict[str, Any] = {"tool_name": tool}
        if pattern:
            compile_matcher(pattern, at="args")
            spec["args"] = pattern
        return Check(run_sync(aevaluate({"tools": {"calls": [spec]}}, self._data(), EvalContext(prices=self._prices))))

    def _checked(self, expect: Mapping[str, Any]) -> Mapping[str, Any]:
        issues = expect_issues(expect)
        if issues:
            raise SpecError(issues, code="evals.case_invalid", subject="expect")
        # ``invariants: {"file": ...}`` is relative to the working directory in code.
        resolved = ResolveResult()
        e = resolve_expect_invariants(expect, "expect", os.getcwd(), resolved)
        if resolved.issues:
            raise SpecError(resolved.issues, code="evals.case_invalid", subject="expect")
        return e or expect

    def upholds(self, invariants: Mapping[str, Any] | Sequence[Mapping[str, Any]], /) -> Check:
        """Check invariants (one, or a list, e.g. from ``load_invariants("policies/booking.yaml")``). Truthy when every
        one holds; ``repr`` names the first violation of each that does not. Raises ``evals.invariant_invalid`` for an
        invalid document, and ``evals.nothing_captured`` when nothing was captured, so an empty trace never upholds an
        invariant by accident. An invariant whose ``each`` matched no event passes with a note, which ``repr`` shows."""
        listed = invariant_list(invariants)
        self._guard()
        return Check(assert_invariants(listed, self._data()))

    def violations(self, invariants: Mapping[str, Any] | Sequence[Mapping[str, Any]], /) -> list[Violation]:
        """Every violation of ``invariants``, in invariant order then event order. Empty when all hold. Raises
        ``evals.nothing_captured`` when nothing was captured."""
        listed = invariant_list(invariants)
        self._guard()
        return find_violations(listed, self._data())

    def diff(self, baseline: Trace | Mapping[str, Any] | Trajectory, /, *, source: str | None = None) -> TrajectoryDiff:
        """What changed against a baseline run (a production trace from ``import_traces``, a fixture run, another
        Trace): tool steps aligned by LCS with argument diffs, the output, and model call, token, cost and latency
        deltas."""
        b = baseline._data() if isinstance(baseline, Trace) else baseline
        return trajectory_diff(b, self._data(), prices=self._prices, source=source)

    def _eval_context(self) -> EvalContext:
        plugins = {**registered_assertions(), **(self._assertions or {})}
        return EvalContext(prices=self._prices, judge=self._judge, plugins=plugins)

    def meets(self, expect: Mapping[str, Any]) -> Check:
        """Evaluate a full Expect block (the YAML ``expect:`` shape). Judges need ``await t.ameets(...)``."""
        e = self._checked(expect)
        return Check(run_sync(aevaluate(e, self._data(), self._eval_context())))

    async def ameets(self, expect: Mapping[str, Any]) -> Check:
        """``meets`` that can call judges."""
        e = self._checked(expect)
        return Check(await aevaluate(e, self._data(), self._eval_context()))

    def within(self, name: str, /) -> Trace:
        """The part of the trace produced under agent ``name`` (descendant events, its last output and error)."""
        sub = Trace(trajectory=within(self._data(), name), judge=self._judge, allow_empty=self._allow_empty)
        sub._prices = self._prices
        sub.output = sub._data().get("output")
        return sub

    def __repr__(self) -> str:
        d = self._data()
        tt = token_totals(d)
        tools = " > ".join(self.tool_names) or "(none)"
        return f"<Trace tools: {tools} | {len(self.model_calls)} model calls | {tt.tokens} tokens>"


def trace(
    *,
    sink: SinkLike | None = None,
    fixture: str | bool | None = None,
    mode: Mode | None = None,
    instrument: InstrumentOption = "auto",
    pricing: Mapping[str, ModelPrice] | None = None,
    judge: Judge | Mapping[str, Judge] | None = None,
    allow_empty: bool = False,
    input: object = _MISSING,
    clock: Clock | None = None,
    ids: IdGenerator | None = None,
    store: FixtureStore | None = None,
    patch: ClockPatch = "wall",
    replay: ReplayOptions | None = None,
    assertions: Mapping[str, AssertionPlugin] | None = None,
) -> Trace:
    """Capture everything inside ``with trace() as t:`` (or ``async with``). ``fixture`` overrides the test's fixture
    file (``False`` disables record and replay); ``mode`` defaults to ``VIEWPORT_EVALS_MODE``, else ``replay`` in CI,
    else ``auto``. ``replay`` adds hosts to record and replay, request-body paths to ignore when matching, and a
    redactor for every exchange before it is written (``ReplayOptions``, as in config). ``meets`` runs ``use:`` plugins
    registered with ``@assertion`` plus ``assertions``."""
    return Trace(
        sink=sink,
        fixture=fixture,
        mode=mode,
        instrument=instrument,
        pricing=pricing,
        judge=judge,
        allow_empty=allow_empty,
        input=input,
        clock=clock,
        ids=ids,
        store=store,
        patch=patch,
        replay=replay,
        assertions=assertions,
    )
