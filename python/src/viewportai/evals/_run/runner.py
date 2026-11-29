"""The runner: modes, repetitions, thresholds, retries, timeouts, fixtures and verdicts. Same semantics as
ts/src/run/runner.ts, pinned by spec/conformance/runner.

=======  ==========  =========================================
mode     agent code  models
=======  ==========  =========================================
replay   runs        served from the fixture's exchanges
auto     runs        replay when recorded, record when missing
record   runs        real; fixture rewritten
rescore  no          none; stored trajectories re-evaluated
live     runs        real; nothing written
=======  ==========  =========================================
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import functools
import inspect
import math
import os
import re
import time
from collections.abc import Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypedDict, TypeVar, cast

from viewportai.core import (
    SYSTEM_CLOCK,
    TRAJECTORY_SCHEMA_URL,
    Clock,
    Event,
    IdGenerator,
    JudgeRequest,
    JudgeVerdict,
    Trajectory,
    TrajectoryRecorder,
    ViewportError,
    canonical_json,
    format_duration,
    iso_timestamp,
    parse_duration,
    stable_json,
    to_json_value,
    tool_server,
    with_sink,
)
from viewportai.core._sink import InScope, coerce_event, current_scope  # pyright: ignore[reportPrivateUsage]

from .._config import MODES, CaseInput, EvalsConfig, Mode, load_config, resolve_agent, resolve_world, wants_prompt
from .._dedupe import dedupe_events
from .._errors import ViewportEvalsError
from .._expect.baseline import assert_baseline
from .._expect.evaluate import MODEL_ATTRIBUTE, EvalContext, aevaluate, reads_trajectory
from .._fixture import (
    FileFixtureStore,
    Fixture,
    FixtureStore,
    file_fixture_store,
    fixture_path_for,
    judgment_key,
    new_fixture,
    staleness,
)
from .._generated import VERSION
from .._instrument import instrument, instrument_scope
from .._invariants.load import union_invariants
from .._matrix import classify_flake, flake_counts, model_summary
from .._messages import msg
from .._pricing import trajectory_cost
from .._replay import (
    ReplaySession,
    blocked_targets,
    mask_event,
    mask_header,
    mask_secrets,
    mask_trajectory,
    masked_paths,
    replay_scope,
    warn_masked,
)
from .._replay.tools import RecordedTools, ToolMiss
from .._replay.transport import outside_replay
from .._trajectory import latency_ms, model_calls, token_totals, tool_names
from .._world import rebuild_state
from ..clock import _REAL_SLEEP, DEFAULT_MAX_SIMULATED, Driver, SimulatedClock, wall_sleep  # pyright: ignore[reportPrivateUsage]
from ..reporters import Reporter, RunStartInfo, combine_reporters
from ..results import ResultsReporter, results_reporter
from ..simulate import DEFAULT_MAX_TURNS, Conversation, UserTurn, next_message, simulated_message

if TYPE_CHECKING:
    from .._case.load import LoadedCase
    from .._world import World, WorldInstance


Status = Literal["pass", "fail", "error", "skip", "xfail", "xpass"]
STATUSES: tuple[Status, ...] = ("pass", "fail", "error", "skip", "xfail", "xpass")
REPORT_SCHEMA_URL = "https://getviewport.com/schemas/evals/report/v1.json"

Verdict = dict[str, Any]
"""``evals/verdict/v1``: ``{id, file?, description?, tags, status, mode, passes, required, total, runs, error?,
reason?, duration_ms?}``. Each run is ``{passed, retries, recorded, assertions, stats, trajectory?}``."""
Report = dict[str, Any]
"""``evals/report/v1``."""

T = TypeVar("T")


CI_VARS: tuple[str, ...] = (
    "JENKINS_URL",
    "BUILD_ID",
    "TF_BUILD",
    "CODEBUILD_BUILD_ID",
    "TEAMCITY_VERSION",
    "BUILDKITE",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "CIRCLECI",
    "TRAVIS",
    "BITBUCKET_BUILD_NUMBER",
    "DRONE",
    "APPVEYOR",
    "SEMAPHORE",
    "BITRISE_IO",
    "CF_BUILD_ID",
    "HARNESS_BUILD_ID",
    "CONTINUOUS_INTEGRATION",
)
"""Variables CI systems set that do not set ``CI``: Jenkins, Azure Pipelines, AWS CodeBuild, TeamCity, Buildkite and
others that do but are worth naming. The TS twin lists the same names."""


def _truthy(v: str | None) -> bool:
    return v is not None and v.strip().lower() not in ("", "false", "0")


def is_ci(env: Mapping[str, str] | None = None) -> bool:
    """Whether this is a CI run. ``CI`` decides when it is set to something (in any case, surrounding spaces ignored):
    ``false`` or ``0`` means not CI, even on a CI system, and anything else means CI. Otherwise any of ``CI_VARS`` set
    to something other than ``false`` or ``0`` means CI. Pinned by spec/conformance/replay/ci.yaml."""
    e = os.environ if env is None else env
    ci = e.get("CI")
    if ci is not None and ci.strip() != "":
        return _truthy(ci)
    return any(_truthy(e.get(name)) for name in CI_VARS)


def default_mode(env: Mapping[str, str] | None = None) -> Mode:
    """``VIEWPORT_EVALS_MODE``, else ``replay`` in CI, else ``auto``."""
    e = os.environ if env is None else env
    m = e.get("VIEWPORT_EVALS_MODE")
    if m:
        if m not in MODES:
            raise ViewportEvalsError("evals.config_invalid", f"VIEWPORT_EVALS_MODE must be one of {', '.join(MODES)}")
        return m
    return "replay" if is_ci(e) else "auto"


def required_passes(c: Mapping[str, Any], total: int) -> int:
    """``min_passes``, else ``ceil(pass_threshold * total)`` (at least 1)."""
    if c.get("min_passes") is not None:
        mp: int = c["min_passes"]
        return mp
    threshold: float = c.get("pass_threshold", 1)
    return max(1, math.ceil(threshold * total - 1e-9))


def _stats(t: Mapping[str, Any], config: EvalsConfig) -> dict[str, Any]:
    cost = trajectory_cost(t, config.prices)
    return {
        "tools": tool_names(t),
        "model_calls": len(model_calls(t)),
        "tokens": token_totals(t).tokens,
        "cost_usd": None if cost.unpriced else cost.usd,
        "latency_ms": latency_ms(t),
    }


# ---------------------------------------------------------------- one agent run


def _turns_of(c: Mapping[str, Any]) -> tuple[list[dict[str, str]], list[str], dict[str, Any]]:
    inp = c["input"]
    if isinstance(inp, str):
        return [], [inp], {}
    msgs: list[Mapping[str, str]] = inp.get("messages") or []
    history = [dict(m) for m in msgs]
    turns = list(inp["turns"]) if inp.get("turns") else [inp["prompt"]] if inp.get("prompt") is not None else []
    return history, turns, dict(inp.get("context") or {})


QUIET_THREADS_CAP_S = 2.0
"""How long (real seconds) settling between episodes waits for executor threads before it stops counting them."""

AGENT_RETURNED_FUNCTION = (
    "the agent returned a function, not its output: `agent` must name the function that runs a case (prom"
    "pt -> str, or CaseInput -> output), not a factory that builds one"
)


def _as_text(v: object) -> str:
    return v if isinstance(v, str) else "" if v is None else stable_json(to_json_value(v))


def _as_trajectory(v: object) -> dict[str, Any] | None:
    if isinstance(v, Trajectory):
        return cast("dict[str, Any]", to_json_value(v))
    if isinstance(v, Mapping) and isinstance(v.get("events"), list) and v.get("$schema") == TRAJECTORY_SCHEMA_URL:  # pyright: ignore[reportUnknownMemberType]
        return dict(cast("Mapping[str, Any]", v))
    return None


def named_error(type_: str, message: str) -> Exception:
    """An exception whose class name is ``type_``, so ``ErrorInfo.type`` round-trips."""
    return cast("type[Exception]", type(type_, (Exception,), {}))(message)


async def _call(agent: Callable[..., Any], arg: object, *, threaded: bool) -> Any:
    if inspect.iscoroutinefunction(agent) or not threaded:
        r = agent(arg)
    else:
        r = await asyncio.to_thread(agent, arg)
    return await r if inspect.isawaitable(r) else r


@dataclass(frozen=True, slots=True)
class DeclaredWorld:
    """A world a case declares: the registered world and the seed for its instances."""

    world: World
    seed: Mapping[str, Any] | None

    def initial(self) -> dict[str, Any]:
        return self.world.initial_state(self.seed)


def declared_worlds(c: Mapping[str, Any], config: EvalsConfig) -> dict[str, DeclaredWorld]:
    """``world:`` of a case, resolved against the config and the packs. Raises ``evals.world_not_found``."""
    out: dict[str, DeclaredWorld] = {}
    decls: Mapping[str, Mapping[str, Any]] = c.get("world") or {}
    for name, d in sorted(decls.items()):
        out[name] = DeclaredWorld(resolve_world(d.get("use", name), config), d.get("seed"))
    return out


def with_world_invariants(expect: Mapping[str, Any] | None, worlds: Mapping[str, DeclaredWorld]) -> Any:
    """The case's expectations plus the invariants its worlds ship (unioned, like suite invariants)."""
    shipped = [dict(i) for d in worlds.values() for i in d.world.invariants]
    if not shipped:
        return expect
    own: object = (expect or {}).get("invariants")
    mine = cast("list[dict[str, Any]]", own) if isinstance(own, list) else []
    return {**(expect or {}), "invariants": union_invariants(shipped, mine)}


_SCRIPT_KINDS = ("user", "approval", "event", "advance")


def _script_of(c: Mapping[str, Any]) -> list[dict[str, Any]] | None:
    """The case's episodes: ``input.script``, or, for a case on a clock, its prompt or turns as user steps."""
    inp: object = c["input"]
    steps = cast("Mapping[str, Any]", inp).get("script") if isinstance(inp, Mapping) else None
    if steps:
        return [dict(step) for step in cast("Sequence[Mapping[str, Any]]", steps)]
    if c.get("clock") is None:
        return None
    _, turns, _ = _turns_of(c)
    return [{"user": t} for t in turns] or [{"user": None}]


def _event_of(step: Mapping[str, Any]) -> dict[str, Any]:
    if "approval" in step:
        return {"type": "approval", **step["approval"]}
    if "event" in step:
        return dict(step["event"])
    return {"type": "user", "content": step.get("user") or ""}


def _case_clock(c: Mapping[str, Any]) -> SimulatedClock | None:
    spec = c.get("clock")
    if spec is None:
        return None
    return SimulatedClock(spec["start"], max_simulated=spec.get("max_simulated", DEFAULT_MAX_SIMULATED))


_CLOCK_LOCKS: dict[asyncio.AbstractEventLoop, asyncio.Lock] = {}


def _clock_lock() -> asyncio.Lock:
    """Cases on a clock patch the running loop's time, so they run one at a time per loop."""
    loop = asyncio.get_running_loop()
    for gone in [k for k in _CLOCK_LOCKS if k.is_closed()]:
        del _CLOCK_LOCKS[gone]
    return _CLOCK_LOCKS.setdefault(loop, asyncio.Lock())


async def run_agent_once(
    c: Mapping[str, Any],
    agent: Callable[..., Any],
    *,
    timeout_ms: int | None = None,
    clock: Clock | None = None,
    ids: IdGenerator | None = None,
    worlds: Mapping[str, DeclaredWorld] | None = None,
    on_start: Callable[[TrajectoryHeader], None] | None = None,
    on_event: Callable[[dict[str, Any]], None] | None = None,
    on_worlds: Callable[[Mapping[str, WorldInstance]], None] | None = None,
    model: str | None = None,
    user: UserTurn | None = None,
    max_turns: int = DEFAULT_MAX_TURNS,
    adapters: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Run the agent once across every turn (or episode) of the case, capturing events. Never raises for agent
    errors. Every call gets fresh instances of ``worlds``, shared by the turns of this run. ``on_start`` gets the
    trajectory header before the agent runs; ``on_event`` gets every event as the recorder keeps it (with its id), as
    JSON data. A case with ``clock`` runs on its own simulated clock (``timeout_ms`` stays on wall time). With
    ``adapters`` (from ``instrument()``), each agent call captures through those framework adapters only."""
    history, turns, context = _turns_of(c)
    script = _script_of(c)
    sim = _case_clock(c)
    if sim is not None:
        clock = sim
    instances: dict[str, WorldInstance] = {
        name: d.world.create(d.seed, name=name) for name, d in (worlds or {}).items()
    }
    if on_worlds is not None:
        on_worlds(instances)
    recorder = TrajectoryRecorder(input=c["input"], clock=clock, ids=ids)
    if on_start is not None:
        head = cast("dict[str, Any]", to_json_value(recorder.finish()))
        on_start({k: head[k] for k in ("$schema", "id", "started_at", "input") if k in head})
    turn = 0

    def sink(e: Event) -> None:
        update: dict[str, Any] = {}
        if "turn" not in e.model_fields_set:
            update["turn"] = turn
        if script is not None and "episode_id" not in e.model_fields_set:
            update["episode_id"] = f"ep_{turn}"
        recorder.emit(e.model_copy(update=update) if update else e)
        if on_event is not None:
            on_event(cast("dict[str, Any]", to_json_value(recorder.events[-1])))

    def scoped() -> contextlib.AbstractContextManager[None]:
        """One agent call captures through ``adapters`` only (``None``: whatever is installed)."""
        return contextlib.nullcontext() if adapters is None else instrument_scope(adapters)

    messages = list(history)
    session: dict[str, Any] = {}
    output: object = None
    error: BaseException | None = None
    prompt_only = wants_prompt(agent)

    def finish_call(r: object) -> None:
        """Take one agent call's return: a trajectory's events and error, or its output."""
        nonlocal output
        traj = _as_trajectory(r)
        if traj is not None:
            for e in traj["events"]:
                sink(coerce_event(e))
            if traj.get("error"):
                raise named_error(traj["error"]["type"], traj["error"]["message"])
            output = traj.get("output")
        elif callable(r):
            raise TypeError(AGENT_RETURNED_FUNCTION)
        else:
            output = r
        messages.append({"role": "assistant", "content": _as_text(output)})

    async def work() -> None:
        nonlocal turn
        steps: list[str | None] = list(turns) if turns else [] if user is not None else [None]
        user_state: dict[str, Any] = {}
        i = 0
        while True:
            if i < len(steps):
                text = steps[i]
            elif user is not None and i < max_turns:
                # A simulated user writes the next turn (outside the agent's capture, inside record and replay).
                last = next((m["content"] for m in reversed(messages) if m["role"] == "assistant"), None)
                produced = await next_message(
                    user, Conversation(list(messages), last, i, c["id"], instances, user_state)
                )
                if produced is None:
                    break
                text = produced
                turn = i
                sink(coerce_event(simulated_message(produced)))
            else:
                break
            turn = i
            i += 1
            if text is not None:
                messages.append({"role": "user", "content": text})
            last_user = next((m for m in reversed(messages) if m["role"] == "user"), None)
            prompt = last_user["content"] if last_user else ""
            arg: object = (
                prompt
                if prompt_only
                else CaseInput(
                    prompt,
                    list(messages),
                    context,
                    session,
                    case_id=c["id"],
                    turn=i - 1,
                    worlds=instances,
                    episode=i - 1,
                    model=model,
                )
            )
            with scoped(), with_sink(sink):
                r = await _call(agent, arg, threaded=timeout_ms is not None)
            finish_call(r)

    async def episodes(steps: list[dict[str, Any]]) -> None:
        """Run ``input.script``: each step is an episode. User, approval and event steps call the agent once; an
        agent call still waiting on simulated time when nothing else can run is suspended and resumes when a later
        ``advance`` wakes its timer. ``advance`` moves the clock between a ``suspend`` and a ``resume`` event."""
        nonlocal turn
        driver = Driver(sim, "timers", auto=False) if sim is not None else None
        suspended: list[tuple[int, asyncio.Task[Any]]] = []
        finished: list[tuple[asyncio.Task[Any], int]] = []
        loop = asyncio.get_running_loop()

        async def quiet() -> None:
            """Wait until nothing runs: no ready task, nothing holding the clock, no executor thread this loop
            started still working (a durable workflow's database calls and sync steps), and no new event over three
            checks. Thread work is waited for by counting the threads, not for a fixed slice of real time, so a slow
            machine cannot let it slip into the next episode; a thread still running after ``QUIET_THREADS_CAP_S``
            of real time (a poller that never ends) stops counting."""
            stable, seen = 0, -1
            cap = time.perf_counter() + QUIET_THREADS_CAP_S
            while stable < 3:
                await (sim.settle() if sim is not None else asyncio.sleep(0))
                n = len(recorder.events) + len(finished)
                threads = sim is not None and sim.threads_busy > 0 and time.perf_counter() < cap
                stable = stable + 1 if n == seen and not (sim is not None and sim.busy) and not threads else 0
                seen = n
                await loop.run_in_executor(None, _REAL_SLEEP, 0.002)

        async def call(arg: object) -> Any:
            with contextlib.ExitStack() as scopes:
                if driver is not None:
                    # Spans read the scope's clock: put the simulated one there.
                    scopes.enter_context(InScope(dataclasses.replace(current_scope(), clock=sim)))
                    scopes.enter_context(with_sink(driver.sink))
                scopes.enter_context(scoped())
                scopes.enter_context(with_sink(sink))
                return await _call(agent, arg, threaded=timeout_ms is not None)

        def on_done(i: int) -> Callable[[asyncio.Task[Any]], None]:
            return lambda task: finished.append((task, i))

        def take_finished() -> None:
            while finished:
                task, _ = finished.pop(0)
                if not task.cancelled():
                    finish_call(task.result())

        if driver is not None:
            driver.start()
        try:
            for i, step in enumerate(steps):
                turn = i
                if "advance" in step:
                    assert sim is not None  # validation: advance needs a clock
                    ms = parse_duration(step["advance"])
                    target = sim.now() + ms
                    if target - sim.start > sim.max_simulated:
                        raise ViewportEvalsError(
                            "evals.simulated_time_exceeded",
                            f"advance {step['advance']} would pass max_simulated "
                            f"({format_duration(sim.max_simulated)} after {iso_timestamp(sim.start)})",
                        )
                    wait_id = f"advance-{i}"
                    sink(coerce_event({"type": "suspend", "wait_id": wait_id, "wait_for": "timer",
                                       "until": iso_timestamp(target), "started_at": sim.iso()}))  # fmt: skip
                    await sim.advance(ms, settle=quiet)
                    await quiet()
                    take_finished()
                    sink(coerce_event({"type": "resume", "wait_id": wait_id, "waited_ms": ms, "started_at": sim.iso()}))
                    continue
                event = _event_of(step)
                if "user" in step and step["user"] is not None:
                    messages.append({"role": "user", "content": step["user"]})
                last_user = next((m for m in reversed(messages) if m["role"] == "user"), None)
                prompt = last_user["content"] if last_user else ""
                arg: object = (
                    (prompt if "user" in step else stable_json(event))
                    if prompt_only
                    else CaseInput(
                        prompt, list(messages), context, session, case_id=c["id"], turn=i, worlds=instances,
                        event=event, episode=i, model=model,
                    )
                )  # fmt: skip
                task = asyncio.ensure_future(call(arg))
                task.add_done_callback(on_done(i))
                if sim is None:
                    await asyncio.wait({task})
                else:
                    while not task.done():
                        await quiet()
                        if not task.done() and not sim.busy and sim.next_due() is not None:
                            suspended.append((i, task))  # waits on the clock: the next advance resumes it
                            break
                await (quiet() if sim is not None else asyncio.sleep(0))
                take_finished()
            if sim is not None:
                await quiet()
            take_finished()
            waiting = [(i, t) for i, t in suspended if not t.done()]
            if waiting:
                for _, t in waiting:
                    t.cancel()
                await asyncio.gather(*(t for _, t in waiting), return_exceptions=True)
                finished.clear()
                i = waiting[0][0]
                raise named_error(
                    "EpisodeSuspended",
                    f"episode {i} still waits on the clock when the script ends; add an advance step after it",
                )
        finally:
            for _, t in suspended:
                if not t.done():
                    t.cancel()
            if driver is not None:
                driver.close()

    async def body() -> None:
        if script is None:
            await work()
        elif sim is None:
            await episodes(script)
        else:
            async with _clock_lock():
                await episodes(script)

    try:
        if timeout_ms is None:
            await body()
        else:
            # In simulated runs the clock jumps (and the loop's time follows it); timeout_ms is a real-time safety
            # net, so it stays on wall time.
            await _with_deadline(body(), timeout_ms, clock, wall=isinstance(clock, SimulatedClock))
    except Exception as err:
        error = err
    t = recorder.finish(output=output, error=error) if error is not None else recorder.finish(output=output)
    data = cast("dict[str, Any]", to_json_value(t))
    data["events"] = dedupe_events(data["events"])
    if model is not None:
        data["attributes"] = {**(data.get("attributes") or {}), MODEL_ATTRIBUTE: model}
    return data


async def _with_deadline(work: Coroutine[Any, Any, None], ms: int, clock: Clock | None, *, wall: bool = False) -> None:
    """Race ``work`` against the clock (every wait goes through the Clock, so a fake clock fires timeouts without
    real waiting), or against real time with ``wall``. The loser is cancelled. Raises ``TimeoutError: timed out after
    <ms>ms``."""
    timer = wall_sleep(ms) if wall else (clock or SYSTEM_CLOCK).sleep(ms)
    job: asyncio.Future[None] = asyncio.ensure_future(work)
    deadline: asyncio.Future[None] = asyncio.ensure_future(timer)
    try:
        done, _ = await asyncio.wait({job, deadline}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for f in (job, deadline):
            if not f.done():
                f.cancel()
    if job in done:
        job.result()
        return
    await asyncio.gather(job, return_exceptions=True)
    raise TimeoutError(f"timed out after {ms}ms")


# ---------------------------------------------------------------- judges with the fixture's judgment cache


def _cached_judge(
    config: EvalsConfig, judgments: dict[str, Any], may_call: bool
) -> Callable[[JudgeRequest], Awaitable[JudgeVerdict]]:
    async def judge(req: JudgeRequest) -> JudgeVerdict:
        key = judgment_key(req.judge, req.rubric, req.threshold, req.value)
        hit = judgments.get(key)
        if hit is not None:
            return JudgeVerdict(passed=hit["passed"], score=hit.get("score"), reason=hit.get("reason"))
        if not may_call:
            raise ViewportEvalsError("evals.judgment_missing", msg("verdict.judgment_missing", {"judge": req.judge}))
        chosen = config.judges.get(req.judge)
        if chosen is None:
            raise ViewportError("core.judge_unavailable", f'no judge named "{req.judge}" is configured')
        # A judge call is the harness's own traffic: strict replay in a concurrent case must not block it.
        with outside_replay():
            v = await chosen(req)
        j: dict[str, Any] = {"judge": req.judge, "passed": v.passed}
        if v.score is not None:
            j["score"] = v.score
        if v.reason is not None:
            j["reason"] = v.reason
        judgments[key] = j
        return v

    return judge


# ---------------------------------------------------------------- one case


TrajectoryHeader = dict[str, Any]
"""What is known about a trajectory before its first event (``$schema``, ``id``, ``started_at``, ``input``): the first
line of a ``*.trajectory.jsonl``."""


class WorldStates(TypedDict):
    """A declared world's state before and after one run."""

    initial: Any
    final: Any


class RunObserver(Protocol):
    """Live hooks for writers that stream a run as it happens (the results directory). Called synchronously and in
    order, possibly from a worker thread (agents with ``timeout_ms`` run in one): ``attempt_start`` when an attempt
    (1-based, the verdict's ``runs[attempt - 1]``) begins, again with the same number when a retry replaces it, then
    ``event`` for every captured event of that attempt. Observers must not raise."""

    def attempt_start(self, c: LoadedCase, attempt: int, header: TrajectoryHeader) -> None: ...
    def event(self, c: LoadedCase, attempt: int, event: dict[str, Any]) -> None: ...


@dataclass(slots=True)
class RunOptions:
    config: EvalsConfig = field(default_factory=load_config)
    """Default: the nearest pyproject's ``[tool.viewport.evals]``, read from the working directory, as
    ``viewport-evals run`` reads it."""
    mode: Mode | None = None
    ci: bool | None = None
    """Treat as CI (strict replay). Default: ``CI`` is set and not ``""``, ``false`` or ``0``."""
    concurrency: int | None = None
    store: FixtureStore | None = None
    clock: Clock | None = None
    ids: IdGenerator | None = None
    on_case_start: Callable[[LoadedCase], None] | None = None
    on_case_done: Callable[[Verdict], None] | None = None
    observer: RunObserver | None = None
    """Streams attempts and events while cases run."""
    model: str | None = None
    """``arun_case``: the model this run qualifies. The agent gets it as ``CaseInput.model``, ``when`` blocks match
    it, the fixture is ``<id>.<model>.fixture.json`` and the verdict carries it."""
    models: Sequence[str] | None = None
    """``arun_cases``: the model matrix (``run --model a,b``); default ``config.models``. One verdict per case and
    model."""
    user: UserTurn | None = None
    """A simulated user (``viewportai.evals.simulate``): after the case's own prompt or turns, it writes each next
    turn from the conversation so far until it returns None or ``max_turns`` turns ran. Not for ``input.script``."""
    max_turns: int = DEFAULT_MAX_TURNS
    repeat: int = 0
    """``arun_cases``: re-run each failed case this many times and classify it flaky (some re-run passed) or regressed
    (none did). ``ok`` ignores flaky failures. Re-runs never write fixtures."""
    reporters: Sequence[Reporter] = ()
    """``arun_cases``: reporters it drives the way ``viewport-evals run`` does: ``on_run_start`` before the first case,
    ``on_case_done`` per verdict, ``on_run_end`` with the report, plus the live hooks ``case_start``,
    ``attempt_start``, ``event`` and ``worlds`` on reporters that have them (``results_reporter``)."""
    results: str | bool = False
    """``arun_cases``: also write the results directory the viewer reads (``viewport-evals ui``): ``True`` for the
    config's ``results_dir``, or a directory (relative to the working directory). Same layout as the CLI writes.
    Default off; the CLI and the pytest plugin turn it on outside CI."""
    extra: dict[str, Any] = field(default_factory=dict[str, Any])


def imported_of(r: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """The imported trajectory a fixture run stands for: kept as ``baseline`` once recorded, else the run itself."""
    if r is None:
        return None
    found = r.get("baseline")
    if found is None and r.get("source") == "imported":
        found = r.get("trajectory")
    return cast("dict[str, Any] | None", found)


def _unrecorded_import(f: Mapping[str, Any]) -> bool:
    runs: list[dict[str, Any]] = f.get("runs") or []
    return any(r.get("source") == "imported" and "exchanges" not in r for r in runs)


def _read_quietly(store: FixtureStore, path: str) -> Fixture | None:
    try:
        return store.read(path)
    except ViewportEvalsError:
        return None


def _point_at_worlds(server: RecordedTools, instances: Mapping[str, WorldInstance]) -> None:
    """``on_miss: world``: whether a world instance of this run has a tool of that name."""
    server.world_has = lambda name: any(t.name == name for w in instances.values() for t in w.tools)


def _miss_message(m: ToolMiss) -> str:
    args = canonical_json({} if m.args is None else m.args)
    return f"{m.tool_name}({args}) is not in the recording; set replay.on_miss to world or live to run it"


def model_fixture_path(path: str, model: str | None) -> str:
    """``<id>.fixture.json`` for a run without a model; ``<id>.<model>.fixture.json`` in a model matrix (unsafe file
    name characters become ``-``), so each model records and replays its own traffic."""
    if model is None:
        return path
    safe = re.sub(r"[^A-Za-z0-9._-]", "-", model)
    return (
        path[: -len(".fixture.json")] + f".{safe}.fixture.json" if path.endswith(".fixture.json") else f"{path}.{safe}"
    )


def _masked_stream(
    observer: RunObserver,
    lc: LoadedCase,
    attempt: int,
    hook: Callable[[dict[str, Any]], dict[str, Any]] | None,
) -> tuple[Callable[[TrajectoryHeader], None], Callable[[dict[str, Any]], None]]:
    """The live hooks of one attempt, with the header and every event masked as the stored trajectory is."""
    header: dict[str, Any] = {}

    def on_start(h: TrajectoryHeader) -> None:
        header.clear()
        header.update(mask_header(h, hook))
        observer.attempt_start(lc, attempt, dict(header))

    def on_event(e: dict[str, Any]) -> None:
        masked = mask_event(e, header, hook)
        if masked is not None:
            observer.event(lc, attempt, masked)

    return on_start, on_event


def _err(code: str, message: str) -> dict[str, str]:
    return {"code": code, "message": message}


async def arun_case(lc: LoadedCase, opts: RunOptions) -> Verdict:
    """Run one case in its mode and return its verdict. Never raises for case-level problems."""
    started = time.perf_counter()
    c = lc.case
    config = opts.config
    ci = is_ci() if opts.ci is None else opts.ci
    mode: Mode = opts.mode or config.mode or default_mode()
    store = opts.store or FileFixtureStore(config.root_dir)
    path = model_fixture_path(fixture_path_for(c, lc.file, config.fixtures_dir), opts.model)
    total: int = c.get("runs", 1)
    required = required_passes(c, total)
    base: Verdict = {
        "id": c["id"], "file": lc.file, "tags": list(c.get("tags") or []), "status": "pass", "mode": mode,
        "passes": 0, "required": required, "total": total, "runs": [],
    }  # fmt: skip
    if c.get("description") is not None:
        base["description"] = c["description"]
    if opts.model is not None:
        base["model"] = opts.model

    def done(**v: Any) -> Verdict:
        # An error message can quote what the agent or a tool saw: it is masked like trajectories, in every mode.
        if isinstance(v.get("error"), dict):
            v["error"] = {**v["error"], "message": mask_secrets(v["error"]["message"])}
        return {**base, **v, "duration_ms": round((time.perf_counter() - started) * 1000)}

    skip = c.get("skip")
    if skip:
        return done(status="skip", required=0, **({"reason": skip} if isinstance(skip, str) else {}))

    try:
        fixture: Fixture | None = None
        if mode not in ("live", "record"):
            fixture = store.read(path)
        stale = staleness(c, fixture) if fixture is not None else None

        effective: Literal["rescore", "replay", "record", "live"]
        if mode in ("rescore", "replay"):
            if fixture is None:
                return done(
                    status="error",
                    error=_err("evals.fixture_missing", msg("verdict.fixture_missing", {"path": path})),
                )
            if stale and ci:
                return done(
                    status="error",
                    error=_err("evals.fixture_stale", msg("verdict.fixture_stale", {"reason": stale})),
                )
            effective = mode
        elif mode == "auto":
            # An imported trace has tool results but no model traffic: its first local run records the model calls.
            fresh = fixture is not None and not stale and not _unrecorded_import(fixture)
            effective = "replay" if fresh else "record"
        else:
            effective = mode

        # The baseline of run i: the imported trajectory it came from (tool stubs serve from it; expect.baseline
        # diffs against it). Record and live modes do not replay the fixture but still read it for that.
        replay_spec: dict[str, Any] = c.get("replay") or {}
        stubs = replay_spec.get("tools") == "recorded"
        prior = fixture
        if prior is None and (stubs or "baseline" in (c.get("expect") or {})):
            prior = _read_quietly(store, path)

        def baseline_of(i: int) -> dict[str, Any] | None:
            runs_: list[dict[str, Any]] = (prior or {}).get("runs") or []
            return imported_of(runs_[i] if i < len(runs_) else runs_[0] if runs_ else None)

        judgments: dict[str, Any] = dict((fixture or {}).get("judgments") or {})
        # A judgment cache miss may call the judge in modes that run the agent and may record. Replay and rescore
        # are offline by contract and never call one. CI alone does not decide: a nightly `--mode live` job judges.
        may_judge = mode not in ("replay", "rescore")
        worlds = declared_worlds(c, config)
        expect = with_world_invariants(c.get("expect"), worlds)
        ctx = EvalContext(
            prices=config.prices,
            judge=_cached_judge(config, judgments, may_judge),
            plugins=config.assertions,
            case=c,
            worlds={name: d.initial() for name, d in worlds.items()} if worlds else None,
            model=opts.model,
        )
        # What leaves the process (results files, reporters, exporters, fixtures) is masked in every mode, with the
        # fixtures' masks and ``redact_trajectory`` hook, and assertions read it, so every mode judges what it stores.
        hook = config.replay.redact_trajectory

        def as_stored(t: dict[str, Any]) -> dict[str, Any]:
            return mask_trajectory(t, hook)

        runs: list[dict[str, Any]] = []
        recorded_runs: list[dict[str, Any]] = []
        passes = 0

        c_expect: dict[str, Any] = c.get("expect") or {}

        async def evaluate_run(
            t: dict[str, Any], retries: int, recorded: bool, baseline: dict[str, Any] | None = None
        ) -> dict[str, Any]:
            if (
                t.get("error") is None
                and not c.get("allow_empty")
                and reads_trajectory(c.get("expect"))
                and not model_calls(t)
            ):
                return {"error": _err("evals.nothing_captured", msg("verdict.nothing_captured", {"hint": ""}))}
            t = {**t, "events": dedupe_events(t.get("events") or [])}  # stored fixtures may hold several layers
            assertions = [
                *await aevaluate(expect, t, ctx),
                *await assert_baseline(c_expect.get("baseline"), t, baseline, ctx),
            ]
            on_worlds = getattr(opts.observer, "worlds", None) if worlds and ctx.worlds is not None else None
            if on_worlds is not None and ctx.worlds is not None:
                states: dict[str, WorldStates] = {}
                for name, initial in ctx.worlds.items():
                    ok, end = rebuild_state(initial, name, t)
                    states[name] = {"initial": initial, "final": end if ok else None}
                on_worlds(lc, len(runs) + 1, states)
            return {
                "passed": all(a["passed"] for a in assertions),
                "retries": retries,
                "recorded": recorded,
                "assertions": assertions,
                "stats": _stats(t, config),
                "trajectory": t,
            }

        if effective == "rescore":
            assert fixture is not None
            for r in fixture["runs"][: max(total, 1)]:
                res = await evaluate_run(as_stored(r["trajectory"]), 0, False, imported_of(r))
                if "error" in res:
                    return done(status="error", error=res["error"], runs=runs)
                runs.append(res)
                passes += 1 if res["passed"] else 0
        else:
            _, agent = resolve_agent(c.get("agent"), config)
            # Framework adapters from ``config.instrument`` (``True``: auto, ``False``: none, or slugs), so an agent on
            # LangGraph or the OpenAI Agents SDK is captured without wrapping itself in ``trace()``. Their hooks are
            # process-wide and installed at most once per process, so this is cheap on every case; each agent call
            # captures through these adapters only, so ``instrument=False`` holds per case.
            adapters = instrument(config.instrument)
            expects_error = c.get("expect", {}).get("error", False) is not False
            plan = min(total, len(fixture["runs"])) if effective == "replay" and fixture is not None else total
            for i in range(plan):
                recorded_run = fixture["runs"][i] if effective == "replay" and fixture is not None else None
                if recorded_run is not None and "exchanges" not in recorded_run:
                    res = await evaluate_run(as_stored(recorded_run["trajectory"]), 0, False, imported_of(recorded_run))
                    if "error" in res:
                        return done(status="error", error=res["error"], runs=runs)
                    runs.append(res)
                    passes += 1 if res["passed"] else 0
                    continue
                retries = 0
                baseline = baseline_of(i)
                attempt = len(runs) + 1
                on_start: Callable[[TrajectoryHeader], None] | None = None
                on_event: Callable[[dict[str, Any]], None] | None = None
                if opts.observer is not None:
                    on_start, on_event = _masked_stream(opts.observer, lc, attempt, hook)
                while True:
                    session = ReplaySession(
                        mode="replay"
                        if effective == "replay"
                        else "record"
                        if effective == "record"
                        else "passthrough",
                        exchanges=recorded_run.get("exchanges") or [] if recorded_run is not None else [],
                        hosts=config.replay.hosts,
                        allow_hosts=[*config.replay.allow_hosts, *replay_spec.get("allow_hosts", [])],
                        ignore=config.replay.ignore,
                        redact=config.replay.redact,
                    )
                    server = (
                        RecordedTools(baseline or {"events": []}, on_miss=replay_spec.get("on_miss", "error"))
                        if stubs
                        else None
                    )
                    on_worlds = functools.partial(_point_at_worlds, server) if server is not None else None
                    # The case asked for replay, so core's "a tool server is answering" warning is acknowledged.
                    with tool_server(server.serve, warn=False) if server is not None else contextlib.nullcontext():
                        async with replay_scope(session):
                            t = await run_agent_once(
                                c,
                                agent,
                                timeout_ms=c.get("timeout_ms"),
                                clock=opts.clock,
                                ids=opts.ids,
                                worlds=worlds,
                                on_start=on_start,
                                on_event=on_event,
                                on_worlds=on_worlds,
                                model=opts.model,
                                user=opts.user,
                                max_turns=opts.max_turns,
                                adapters=adapters,
                            )
                    if session.blocked:
                        return done(
                            status="error",
                            error=_err(
                                "evals.replay_blocked",
                                msg("verdict.replay_blocked", {"targets": blocked_targets(session.blocked)}),
                            ),
                            blocked=len(session.blocked),
                            runs=runs,
                        )
                    if session.misses:
                        return done(
                            status="error",
                            error=_err("evals.recording_miss", session.misses[0].message),
                            runs=runs,
                        )
                    tool_miss = next((m for m in (server.misses if server else []) if m.handled == "error"), None)
                    if tool_miss is not None:
                        return done(
                            status="error", error=_err("evals.replay_tool_miss", _miss_message(tool_miss)), runs=runs
                        )
                    if t.get("error") is not None and not expects_error and retries < c.get("retries", 0):
                        retries += 1
                        continue
                    break
                # A run is judged on what it stores, so a record run passes or fails exactly as its replay will.
                stored = as_stored(t)
                if effective == "record":
                    imported = {"source": "imported", "baseline": baseline} if baseline is not None else {}
                    recorded_runs.append({**imported, "exchanges": list(session.exchanges), "trajectory": stored})
                # `recorded` means real model traffic was captured (and billed), not merely that a fixture was written.
                recorded = effective == "record" and len(session.exchanges) > 0
                res = await evaluate_run(stored, retries, recorded, baseline)
                if stored is not t and "passed" in res and not res["passed"]:
                    warn_masked(c["id"], masked_paths(t, stored))
                if "error" in res:
                    return done(status="error", error=res["error"], runs=runs)
                runs.append(res)
                passes += 1 if res["passed"] else 0
                remaining = plan - len(runs)
                if effective == "live" and (passes >= required or passes + remaining < required):
                    break

        now = iso_timestamp((opts.clock or SYSTEM_CLOCK).now())
        if effective == "record":
            store.write(path, new_fixture(c, recorded_runs, now, judgments))
        elif fixture is not None and len(judgments) > len(fixture.get("judgments") or {}):
            store.write(path, {**fixture, "judgments": judgments})

        passed = passes >= required
        status: Status = "pass" if passed else "fail"
        if c.get("xfail"):
            status = "xpass" if passed else "xfail"
        v = done(status=status, passes=passes, runs=runs)
        if isinstance(c.get("xfail"), str):
            v["reason"] = c["xfail"]
        return v
    except ViewportError as err:
        return done(status="error", error=_err(err.code, err.message))
    except Exception as err:
        return done(status="error", error=_err("evals.run_failed", str(err)))


# ---------------------------------------------------------------- many cases


def _options(opts: RunOptions | None, kwargs: dict[str, Any]) -> RunOptions:
    if opts is not None:
        return dataclasses.replace(opts, **kwargs) if kwargs else opts
    return RunOptions(**kwargs)


class _Observers:
    """Streams attempts and events to every live hook: the caller's observer and the reporters that have them."""

    def __init__(self, targets: Sequence[object]) -> None:
        self._attempt = [f for t in targets if callable(f := getattr(t, "attempt_start", None))]
        self._event = [f for t in targets if callable(f := getattr(t, "event", None))]
        self._worlds = [f for t in targets if callable(f := getattr(t, "worlds", None))]
        # The runner computes world states only for an observer with a `worlds` hook.
        self.worlds = self._on_worlds if self._worlds else None

    def attempt_start(self, c: LoadedCase, attempt: int, header: TrajectoryHeader) -> None:
        for f in self._attempt:
            f(c, attempt, header)

    def event(self, c: LoadedCase, attempt: int, event: dict[str, Any]) -> None:
        for f in self._event:
            f(c, attempt, event)

    def _on_worlds(self, c: LoadedCase, attempt: int, states: Mapping[str, WorldStates]) -> None:
        for f in self._worlds:
            f(c, attempt, states)


def _results_of(results: str | bool, config: EvalsConfig) -> ResultsReporter | None:
    if results is False:
        return None
    directory = config.results_dir if results is True else results
    return results_reporter(directory, config_path=config.path)


async def arun_cases(
    cases: Sequence[LoadedCase],
    opts: RunOptions | None = None,
    /,
    *,
    config: EvalsConfig | None = None,
    mode: Mode | None = None,
    ci: bool | None = None,
    concurrency: int | None = None,
    store: FixtureStore | None = None,
    models: Sequence[str] | None = None,
    repeat: int | None = None,
    user: UserTurn | None = None,
    reporters: Sequence[Reporter] | None = None,
    results: str | bool | None = None,
) -> Report:
    """Run cases with bounded concurrency and return the report. Verdicts keep load order (per case, one per model in
    a model matrix). Without ``config``, the nearest pyproject's ``[tool.viewport.evals]`` is read. ``reporters`` get
    every hook, in order, as in ``viewport-evals run``; ``results=True`` (or a directory) writes the results
    directory the viewer reads."""
    given = {
        "config": config, "mode": mode, "ci": ci, "concurrency": concurrency, "store": store, "models": models,
        "repeat": repeat, "user": user, "reporters": reporters, "results": results,
    }  # fmt: skip
    opts = _options(opts, {k: v for k, v in given.items() if v is not None})
    targets: list[Reporter] = list(opts.reporters)
    written = _results_of(opts.results, opts.config)
    if written is not None:
        targets.append(written)
    if not targets:
        return await _arun_cases(cases, opts)
    reporter = combine_reporters(targets)
    starts = [f for t in targets if callable(f := getattr(t, "case_start", None))]
    own_start, own_done = opts.on_case_start, opts.on_case_done

    def case_start(lc: LoadedCase) -> None:
        if own_start is not None:
            own_start(lc)
        for f in starts:
            f(lc)

    def case_done(v: Verdict) -> None:
        if own_done is not None:
            own_done(v)
        reporter.on_case_done(v)

    driven = dataclasses.replace(
        opts, on_case_start=case_start, on_case_done=case_done,
        observer=_Observers([o for o in (opts.observer, *targets) if o is not None]),
    )  # fmt: skip
    run_mode: Mode = opts.mode or opts.config.mode or default_mode()
    try:
        reporter.on_run_start(RunStartInfo(run_mode, len(cases), is_ci() if opts.ci is None else opts.ci))
        report = await _arun_cases(cases, driven)
        reporter.on_run_end(report)
    finally:
        for t in targets:
            if isinstance(t, ResultsReporter):
                t.writer.interrupt()  # marks unfinished work after an error; a no-op after a normal end
    return report


async def _arun_cases(cases: Sequence[LoadedCase], opts: RunOptions) -> Report:
    started = time.perf_counter()
    run_mode: Mode = opts.mode or opts.config.mode or default_mode()
    limit = max(1, opts.concurrency or opts.config.concurrency)
    sem = asyncio.Semaphore(limit)
    case_opts = dataclasses.replace(opts, mode=run_mode, reporters=(), results=False)

    models = list(opts.models if opts.models is not None else opts.config.models)
    per_case: list[str | None] = [*models] if models else [None]
    jobs: list[tuple[LoadedCase, str | None]] = [(lc, m) for lc in cases for m in per_case]

    async def one(lc: LoadedCase, model: str | None) -> Verdict:
        async with sem:
            if opts.on_case_start:
                opts.on_case_start(lc)
            v = await arun_case(lc, dataclasses.replace(case_opts, model=model))
            if opts.repeat > 0 and v["status"] == "fail":
                v = {**v, "flake": await _rerun(lc, dataclasses.replace(case_opts, model=model), opts.repeat)}
            if opts.on_case_done:
                opts.on_case_done(v)
            return v

    verdicts = list(await asyncio.gather(*(one(lc, m) for lc, m in jobs)))
    counts: dict[str, int] = dict.fromkeys(STATUSES, 0)
    recorded = 0
    blocked = 0
    for v in verdicts:
        counts[v["status"]] += 1
        recorded += sum(1 for r in v["runs"] if r["recorded"])
        blocked += v.get("blocked", 0)
    flakes = flake_counts(verdicts)
    report: Report = {
        "$schema": REPORT_SCHEMA_URL,
        "tool": {"package": "viewport-evals", "version": VERSION, "language": "python"},
        "mode": run_mode,
        "counts": counts,
        # With --repeat, a failure that passed on a re-run is flaky and does not fail the report; a regressed one does.
        "ok": counts["fail"] - flakes["flaky"] == 0 and counts["error"] == 0 and counts["xpass"] == 0,
        "recorded": recorded,
        "blocked": blocked,
        "verdicts": verdicts,
        "duration_ms": round((time.perf_counter() - started) * 1000),
    }
    if models:
        report["models"] = model_summary(verdicts, models)
    if opts.repeat > 0:
        report["flakes"] = flakes
    return report


class _ReadOnlyStore:
    """Re-runs read the fixtures but never write them."""

    def __init__(self, inner: FixtureStore) -> None:
        self._inner = inner

    def read(self, path: str) -> Fixture | None:
        return self._inner.read(path)

    def write(self, path: str, fixture: Fixture) -> None:
        return None


async def _rerun(lc: LoadedCase, opts: RunOptions, times: int) -> dict[str, Any]:
    """Re-run a failed case ``times`` times, without observers or fixture writes, and classify the failure."""
    quiet = dataclasses.replace(
        opts, store=_ReadOnlyStore(opts.store or file_fixture_store), observer=None, on_case_start=None,
        on_case_done=None,
    )  # fmt: skip
    passes = 0
    for _ in range(times):
        passes += 1 if (await arun_case(lc, quiet))["status"] == "pass" else 0
    return classify_flake(passes, times)


def _run(coro: Coroutine[Any, Any, T]) -> T:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    coro.close()
    raise ViewportEvalsError("evals.config_invalid", "an event loop is running here: use `await arun_cases(...)`")


def run_case(lc: LoadedCase, opts: RunOptions) -> Verdict:
    """Synchronous ``arun_case``."""
    return _run(arun_case(lc, opts))


def run_cases(
    cases: Sequence[LoadedCase],
    opts: RunOptions | None = None,
    /,
    *,
    config: EvalsConfig | None = None,
    mode: Mode | None = None,
    ci: bool | None = None,
    concurrency: int | None = None,
    store: FixtureStore | None = None,
    models: Sequence[str] | None = None,
    repeat: int | None = None,
    user: UserTurn | None = None,
    reporters: Sequence[Reporter] | None = None,
    results: str | bool | None = None,
) -> Report:
    """Synchronous ``arun_cases``: ``run_cases(load_cases(), mode="replay", results=True)``."""
    return _run(
        arun_cases(
            cases, opts, config=config, mode=mode, ci=ci, concurrency=concurrency, store=store, models=models,
            repeat=repeat, user=user, reporters=reporters, results=results,
        )
    )  # fmt: skip
