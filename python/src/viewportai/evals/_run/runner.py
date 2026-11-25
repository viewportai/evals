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
import dataclasses
import functools
import inspect
import math
import os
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
    iso_timestamp,
    stable_json,
    to_json_value,
    with_sink,
)
from viewportai.core._sink import coerce_event  # pyright: ignore[reportPrivateUsage]

from .._config import MODES, CaseInput, EvalsConfig, Mode, resolve_agent, resolve_world, wants_prompt
from .._dedupe import dedupe_events
from .._errors import ViewportEvalsError
from .._expect.evaluate import EvalContext, aevaluate, reads_trajectory
from .._fixture import (
    Fixture,
    FixtureStore,
    file_fixture_store,
    fixture_path_for,
    judgment_key,
    new_fixture,
    staleness,
)
from .._generated import VERSION
from .._invariants.load import union_invariants
from .._messages import msg
from .._pricing import trajectory_cost
from .._replay import ReplaySession, replay_scope
from .._trajectory import latency_ms, model_calls, token_totals, tool_names
from .._world import rebuild_state
from ..clock import SimulatedClock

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


def is_ci(env: Mapping[str, str] | None = None) -> bool:
    ci = (os.environ if env is None else env).get("CI")
    return ci is not None and ci not in ("", "false", "0")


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
) -> dict[str, Any]:
    """Run the agent once across every turn of the case, capturing events. Never raises for agent errors. Every
    call gets fresh instances of ``worlds``, shared by the turns of this run. ``on_start`` gets the trajectory header
    before the agent runs; ``on_event`` gets every event as the recorder keeps it (with its id), as JSON data."""
    history, turns, context = _turns_of(c)
    instances: dict[str, WorldInstance] = {
        name: d.world.create(d.seed, name=name) for name, d in (worlds or {}).items()
    }
    recorder = TrajectoryRecorder(input=c["input"], clock=clock, ids=ids)
    if on_start is not None:
        head = cast("dict[str, Any]", to_json_value(recorder.finish()))
        on_start({k: head[k] for k in ("$schema", "id", "started_at", "input") if k in head})
    turn = 0

    def sink(e: Event) -> None:
        recorder.emit(e if "turn" in e.model_fields_set else e.model_copy(update={"turn": turn}))
        if on_event is not None:
            on_event(cast("dict[str, Any]", to_json_value(recorder.events[-1])))

    messages = list(history)
    session: dict[str, Any] = {}
    output: object = None
    error: BaseException | None = None
    prompt_only = wants_prompt(agent)

    async def work() -> None:
        nonlocal turn, output
        steps: list[str | None] = list(turns) if turns else [None]
        for i, text in enumerate(steps):
            turn = i
            if text is not None:
                messages.append({"role": "user", "content": text})
            last_user = next((m for m in reversed(messages) if m["role"] == "user"), None)
            prompt = last_user["content"] if last_user else ""
            arg: object = (
                prompt
                if prompt_only
                else CaseInput(prompt, list(messages), context, session, case_id=c["id"], turn=i, worlds=instances)
            )
            with with_sink(sink):
                r = await _call(agent, arg, threaded=timeout_ms is not None)
            traj = _as_trajectory(r)
            if traj is not None:
                for e in traj["events"]:
                    sink(coerce_event(e))
                if traj.get("error"):
                    raise named_error(traj["error"]["type"], traj["error"]["message"])
                output = traj.get("output")
            else:
                output = r
            messages.append({"role": "assistant", "content": _as_text(output)})

    try:
        if timeout_ms is None:
            await work()
        else:
            # In simulated runs the clock jumps; timeout_ms is a real-time safety net, so it stays on wall time.
            wall = SYSTEM_CLOCK if isinstance(clock, SimulatedClock) else clock
            await _with_deadline(work(), timeout_ms, wall)
    except Exception as err:
        error = err
    t = recorder.finish(output=output, error=error) if error is not None else recorder.finish(output=output)
    data = cast("dict[str, Any]", to_json_value(t))
    data["events"] = dedupe_events(data["events"])
    return data


async def _with_deadline(work: Coroutine[Any, Any, None], ms: int, clock: Clock | None) -> None:
    """Race ``work`` against the clock (every wait goes through the Clock, so a fake clock fires timeouts without
    real waiting). The loser is cancelled. Raises ``TimeoutError: timed out after <ms>ms``."""
    timer = (clock or SYSTEM_CLOCK).sleep(ms)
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
    config: EvalsConfig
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
    extra: dict[str, Any] = field(default_factory=dict[str, Any])


def _err(code: str, message: str) -> dict[str, str]:
    return {"code": code, "message": message}


async def arun_case(lc: LoadedCase, opts: RunOptions) -> Verdict:
    """Run one case in its mode and return its verdict. Never raises for case-level problems."""
    started = time.perf_counter()
    c = lc.case
    config = opts.config
    ci = is_ci() if opts.ci is None else opts.ci
    mode: Mode = opts.mode or config.mode or default_mode()
    store = opts.store or file_fixture_store
    path = fixture_path_for(c, lc.file, config.fixtures_dir)
    total: int = c.get("runs", 1)
    required = required_passes(c, total)
    base: Verdict = {
        "id": c["id"], "file": lc.file, "tags": list(c.get("tags") or []), "status": "pass", "mode": mode,
        "passes": 0, "required": required, "total": total, "runs": [],
    }  # fmt: skip
    if c.get("description") is not None:
        base["description"] = c["description"]

    def done(**v: Any) -> Verdict:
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
            effective = "replay" if fixture is not None and not stale else "record"
        else:
            effective = mode

        judgments: dict[str, Any] = dict((fixture or {}).get("judgments") or {})
        may_judge = not ci and mode != "replay"
        worlds = declared_worlds(c, config)
        expect = with_world_invariants(c.get("expect"), worlds)
        ctx = EvalContext(
            prices=config.prices,
            judge=_cached_judge(config, judgments, may_judge),
            plugins=config.assertions,
            case=c,
            worlds={name: d.initial() for name, d in worlds.items()} if worlds else None,
        )
        runs: list[dict[str, Any]] = []
        recorded_runs: list[dict[str, Any]] = []
        passes = 0

        async def evaluate_run(t: dict[str, Any], retries: int, recorded: bool) -> dict[str, Any]:
            if (
                t.get("error") is None
                and not c.get("allow_empty")
                and reads_trajectory(c.get("expect"))
                and not model_calls(t)
            ):
                return {"error": _err("evals.nothing_captured", msg("verdict.nothing_captured", {"hint": ""}))}
            t = {**t, "events": dedupe_events(t.get("events") or [])}  # stored fixtures may hold several layers
            assertions = await aevaluate(expect, t, ctx)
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
                res = await evaluate_run(r["trajectory"], 0, False)
                if "error" in res:
                    return done(status="error", error=res["error"], runs=runs)
                runs.append(res)
                passes += 1 if res["passed"] else 0
        else:
            _, agent = resolve_agent(c.get("agent"), config)
            expects_error = c.get("expect", {}).get("error", False) is not False
            plan = min(total, len(fixture["runs"])) if effective == "replay" and fixture is not None else total
            for i in range(plan):
                recorded_run = fixture["runs"][i] if effective == "replay" and fixture is not None else None
                if recorded_run is not None and "exchanges" not in recorded_run:
                    res = await evaluate_run(recorded_run["trajectory"], 0, False)
                    if "error" in res:
                        return done(status="error", error=res["error"], runs=runs)
                    runs.append(res)
                    passes += 1 if res["passed"] else 0
                    continue
                retries = 0
                attempt = len(runs) + 1
                on_start: Callable[[TrajectoryHeader], None] | None = None
                on_event: Callable[[dict[str, Any]], None] | None = None
                if opts.observer is not None:
                    on_start = functools.partial(opts.observer.attempt_start, lc, attempt)
                    on_event = functools.partial(opts.observer.event, lc, attempt)
                while True:
                    session = ReplaySession(
                        mode="replay"
                        if effective == "replay"
                        else "record"
                        if effective == "record"
                        else "passthrough",
                        exchanges=recorded_run.get("exchanges") or [] if recorded_run is not None else [],
                        hosts=config.replay.hosts,
                        ignore=config.replay.ignore,
                        redact=config.replay.redact,
                    )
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
                        )
                    if session.misses:
                        return done(
                            status="error",
                            error=_err("evals.recording_miss", session.misses[0].message),
                            runs=runs,
                        )
                    if t.get("error") is not None and not expects_error and retries < c.get("retries", 0):
                        retries += 1
                        continue
                    break
                if effective == "record":
                    recorded_runs.append({"exchanges": list(session.exchanges), "trajectory": t})
                # `recorded` means real model traffic was captured (and billed), not merely that a fixture was written.
                recorded = effective == "record" and len(session.exchanges) > 0
                res = await evaluate_run(t, retries, recorded)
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
    if "config" not in kwargs or kwargs["config"] is None:
        from .._config import load_config  # noqa: PLC0415 - reading pyproject only when no config is given

        kwargs["config"] = load_config()
    return RunOptions(**kwargs)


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
) -> Report:
    """Run cases with bounded concurrency and return the report. Verdicts keep load order. Without ``config``, the
    nearest pyproject's ``[tool.viewport.evals]`` is read."""
    given = {"config": config, "mode": mode, "ci": ci, "concurrency": concurrency, "store": store}
    opts = _options(opts, {k: v for k, v in given.items() if v is not None})
    started = time.perf_counter()
    run_mode: Mode = opts.mode or opts.config.mode or default_mode()
    limit = max(1, opts.concurrency or opts.config.concurrency)
    sem = asyncio.Semaphore(limit)
    case_opts = dataclasses.replace(opts, mode=run_mode)

    async def one(lc: LoadedCase) -> Verdict:
        async with sem:
            if opts.on_case_start:
                opts.on_case_start(lc)
            v = await arun_case(lc, case_opts)
            if opts.on_case_done:
                opts.on_case_done(v)
            return v

    verdicts = list(await asyncio.gather(*(one(lc) for lc in cases)))
    counts: dict[str, int] = dict.fromkeys(STATUSES, 0)
    recorded = 0
    for v in verdicts:
        counts[v["status"]] += 1
        recorded += sum(1 for r in v["runs"] if r["recorded"])
    return {
        "$schema": REPORT_SCHEMA_URL,
        "tool": {"package": "viewport-evals", "version": VERSION, "language": "python"},
        "mode": run_mode,
        "counts": counts,
        "ok": counts["fail"] == 0 and counts["error"] == 0 and counts["xpass"] == 0,
        "recorded": recorded,
        "verdicts": verdicts,
        "duration_ms": round((time.perf_counter() - started) * 1000),
    }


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
) -> Report:
    """Synchronous ``arun_cases``: ``run_cases(load_cases(), mode="replay")``."""
    return _run(arun_cases(cases, opts, config=config, mode=mode, ci=ci, concurrency=concurrency, store=store))
