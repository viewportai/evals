"""``aevaluate(expect, trajectory, ctx)``: the one evaluation engine behind YAML cases, ``t.meets()``, ``t.called()``
and the pytest plugin. A pure function of its inputs (plus judges, which the runner caches), so Python and
TypeScript produce byte-identical results. Groups run in a fixed order: error, tools, model_calls, budget, output,
approvals, gated, skills, agents, handoffs, events, invariants,
world, use.
"""

from __future__ import annotations

import inspect
import re
from collections.abc import Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass, field, replace
from functools import lru_cache
from typing import Any, TypeVar, cast

from viewportai.core import (
    CompiledMatcher,
    Judge,
    JudgeRequest,
    JudgeVerdict,
    MatchFailure,
    Trajectory,
    ViewportError,
    compile_matcher,
    format_range,
    in_range,
    parse_json,
    stable_json,
)
from viewportai.core._matcher import _MISSING as _CORE_MISSING  # pyright: ignore[reportPrivateUsage]

from .._errors import ViewportEvalsError
from .._invariants.evaluate import assert_invariants
from .._messages import error_text, failures, msg, usd
from .._pricing import DEFAULT_PRICES, PriceTable, trajectory_cost
from .._trajectory import (
    Json,
    agent_ran,
    agent_subtree,
    approval_requests,
    approval_status,
    events,
    events_of,
    failed,
    gated_events,
    latency_ms,
    loaded_skills,
    model_calls,
    token_totals,
    tool_calls,
    within,
)
from .._util import is_plain_object, join_path
from .._world._expect import assert_worlds
from .plugins import AssertionPlugin, Outcome
from .result import MISSING, AssertionResult, result, sorted_entries
from .sequence import assert_sequence, name_matches

T = TypeVar("T")


PLUGIN_REGISTRY = ['Python: register it with @assertion("name")']
"""Where a missing ``use:`` plugin should be registered, named in ``evals.plugin_not_found`` (YAML cases are shared
between languages, so the error says which one looked). The conformance harness swaps in a neutral label."""


@dataclass(slots=True)
class EvalContext:
    prices: PriceTable = field(default_factory=lambda: DEFAULT_PRICES)
    judge: Judge | Mapping[str, Judge] | None = None
    """Judges for ``judge`` matchers (the runner wraps them with the fixture's judgment cache)."""
    plugins: Mapping[str, AssertionPlugin] = field(default_factory=dict[str, AssertionPlugin])
    case: Mapping[str, Any] | None = None
    model: str | None = None
    """The model this run qualifies (``run --model``, ``models:``); ``when`` blocks match it."""
    worlds: Mapping[str, Any] | None = None
    """The initial state of each world the case declares, keyed by its name under ``world:``. With it, every declared
    world reports faults and ``expect.world`` rebuilds end states from the recorded ``world_change`` events."""


# ---------------------------------------------------------------- matchers


@lru_cache(maxsize=4096)
def _compiled(key: str, at: str) -> CompiledMatcher:
    return compile_matcher(_SPECS.pop(key), at=at)


_SPECS: dict[str, object] = {}


def _compile(spec: object, at: str) -> CompiledMatcher:
    key = stable_json(spec)
    _SPECS[key] = spec
    try:
        return _compiled(key, at)
    finally:
        _SPECS.pop(key, None)


async def _match_failures(
    spec: object, value: object, at: str, ctx: EvalContext
) -> tuple[list[MatchFailure], float | None]:
    m = _compile(spec, at)
    if not m.uses_judge:
        return list(m.match(value).failures), None
    score: list[float] = []
    judge = ctx.judge

    def pick(name: str) -> Judge | None:
        if isinstance(judge, Mapping):
            return judge.get(name)  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        return judge

    async def scored(req: JudgeRequest) -> JudgeVerdict:
        chosen = pick(req.judge)
        if chosen is None:
            raise ViewportError("core.judge_unavailable", f'no judge named "{req.judge}" is configured')
        v = await chosen(req)
        if v.score is not None:
            score.append(v.score)
        return v

    r = await m.amatch(value, judge=scored)
    return list(r.failures), (score[-1] if score else None)


def _as_sequence(v: object) -> Mapping[str, Any] | None:
    if v is None:
        return None
    if isinstance(v, list):
        return {"called": v}
    return cast("Mapping[str, Any]", v)


_FENCE = re.compile(r"```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```")
_JSON_OPS = frozenset({"json_schema", "jsonpath"})


def _unwrap_fence(spec: object, value: object) -> object:
    """For ``json_schema`` / ``jsonpath`` matchers on a string holding a fenced json block, match the block."""
    if not isinstance(value, str) or not is_plain_object(spec):
        return value
    if not any(k in _JSON_OPS for k in spec):
        return value
    ok, _ = parse_json(value)
    if ok:
        return value
    m = _FENCE.search(value)
    return m.group(1) if m else value


# ---------------------------------------------------------------- groups


async def _error_failures(spec: Mapping[str, Any], e: Json, ctx: EvalContext, at: str) -> list[str]:
    out: list[str] = []
    for k in ("type", "message"):
        if k not in spec:
            continue
        where = join_path(at, k)
        f, _ = await _match_failures(spec[k], e[k], where, ctx)
        if f:
            out.append(failures(where, f))
    return out


async def _call_failures(m: Mapping[str, Any], c: Json, ctx: EvalContext) -> list[str]:
    out: list[str] = []
    if "args" in m:
        f, _ = await _match_failures(m["args"], c.get("args", MISSING_VALUE), "args", ctx)
        if f:
            out.append(failures("args", f))
    if "result" in m:
        f, _ = await _match_failures(m["result"], c.get("result", MISSING_VALUE), "result", ctx)
        if f:
            out.append(failures("result", f))
    if "error" in m:
        err: Json | None = c["error"] if failed(c) else None
        want = m["error"]
        if want is False:
            if err is not None:
                out.append(msg("tools.calls.error_unexpected", {"error": error_text(err)}))
        elif err is None:
            out.append(msg("tools.calls.error_missing"))
        elif want is not True:
            out.extend(await _error_failures(want, err, ctx, "error"))
    return out


# A value that is absent (TypeScript's ``undefined``): matchers report it as missing, not as null.
# TODO(core request 2026-11-25): import the public ``MISSING`` once core exports it.
MISSING_VALUE: Any = _CORE_MISSING


async def _assert_call(m: Mapping[str, Any], i: int, t: Json, ctx: EvalContext) -> AssertionResult:
    tool = m["tool_name"]
    name = f"tools.calls[{i}]({tool})"
    scope = agent_subtree(t, m["agent"]) if "agent" in m else None
    candidates = [
        e
        for idx, e in enumerate(events(t))
        if e.get("type") == "tool_call"
        and name_matches(tool, str(e.get("tool_name") or ""))
        and (scope is None or idx in scope)
    ]
    total0 = len(candidates)
    count = m.get("count")
    if total0 == 0:
        if count is not None and in_range(0, count):
            return result(name, True, msg("tools.calls.count.pass", {"n": 0}), count, 0)
        return result(name, False, msg("tools.calls.none", {"tool": tool}))
    which = m.get("which", "any")
    if isinstance(which, int) and not isinstance(which, bool):
        if which - 1 >= len(candidates):
            return result(name, False, msg("tools.calls.missing_index", {"index": which, "tool": tool, "n": total0}))
        candidates = [candidates[which - 1]]
    elif which == "first":
        candidates = candidates[:1]
    elif which == "last":
        candidates = candidates[-1:]

    per = [await _call_failures(m, c, ctx) for c in candidates]
    passing = sum(1 for f in per if not f)
    total = len(candidates)
    if count is not None:
        return (
            result(name, True, msg("tools.calls.count.pass", {"n": passing}), count, passing)
            if in_range(passing, count)
            else result(
                name,
                False,
                msg("tools.calls.count.fail", {"range": format_range(count), "tool": tool, "n": passing}),
                count,
                passing,
            )
        )
    if which == "all":
        bad = next((k for k, f in enumerate(per) if f), -1)
        return (
            result(name, True, msg("tools.calls.all.pass", {"total": total}))
            if bad < 0
            else result(
                name,
                False,
                msg(
                    "tools.calls.all.fail",
                    {"index": bad + 1, "total": total, "failures": "; ".join(per[bad])},
                ),
            )
        )
    if passing > 0:
        return result(name, True, msg("tools.calls.any.pass", {"passing": passing, "total": total}))
    closest = per[0]
    for f in per:
        if len(f) < len(closest):
            closest = f
    if total == 1:
        return result(name, False, msg("tools.calls.one.fail", {"failures": "; ".join(closest)}))
    return result(name, False, msg("tools.calls.closest.fail", {"failures": "; ".join(closest), "total": total}))


async def _assert_tools(spec: Mapping[str, Any], t: Json, ctx: EvalContext) -> list[AssertionResult]:
    calls = tool_calls(t)
    out = assert_sequence("tools", spec, [str(c.get("tool_name")) for c in calls])
    if spec.get("no_errors"):
        bad = [c for c in calls if failed(c)]
        out.append(
            result(
                "tools.no_errors",
                False,
                msg(
                    "tools.no_errors.fail",
                    {"errors": "; ".join(f"{c.get('tool_name')}: {error_text(c['error'])}" for c in bad)},
                ),
            )
            if bad
            else result("tools.no_errors", True, msg("tools.no_errors.pass"))
        )
    for i, m in enumerate(spec.get("calls") or []):
        out.append(await _assert_call(m, i, t, ctx))
    return out


def _latency_unit(n: float) -> str:
    return msg("budget.latency.unit", {"n": n})


def _tokens_unit(n: float) -> str:
    return msg("budget.tokens.unit", {"n": n})


_BUDGET_KEYS = ("tokens", "input_tokens", "output_tokens", "cost_usd", "latency_ms")


def assert_budget(spec: Mapping[str, Any], t: Json, ctx: EvalContext) -> list[AssertionResult]:
    out: list[AssertionResult] = []
    totals = token_totals(t)
    for k in _BUDGET_KEYS:
        if k not in spec:
            continue
        limit = spec[k]
        name = f"budget.{k}"
        if limit is None:
            out.append(result(name, False, msg("seq.placeholder"), None))
            continue
        if k == "cost_usd":
            cost = trajectory_cost(t, ctx.prices)
            if cost.unpriced:
                out.append(result(name, False, msg("budget.unpriced", {"names": ", ".join(cost.unpriced)}), limit))
                continue
            actual: float = cost.usd
            fmt: Callable[[float], str] = usd
        elif k == "latency_ms":
            actual = latency_ms(t)
            fmt = _latency_unit
        else:
            actual = getattr(totals, k)
            fmt = _tokens_unit

        ok = actual <= limit
        out.append(
            result(
                name,
                ok,
                msg("budget.pass" if ok else "budget.fail", {"actual": fmt(actual), "limit": fmt(limit)}),
                limit,
                actual,
            )
        )
    return out


async def _assert_output(spec: object, t: Json, ctx: EvalContext) -> list[AssertionResult]:
    many = isinstance(spec, list)
    specs: Sequence[object] = cast("list[object]", spec) if many else [spec]
    out: list[AssertionResult] = []
    value = t.get("output", MISSING_VALUE)
    for i, m in enumerate(specs):
        name = f"output[{i}]" if many else "output"
        f, score = await _match_failures(m, _unwrap_fence(m, value), name, ctx)
        out.append(
            result(name, False, msg("output.fail", {"failures": failures("output", f)}), MISSING, MISSING, score)
            if f
            else result(name, True, msg("output.pass"), MISSING, MISSING, score)
        )
    return out


def _status_results(
    out: list[AssertionResult], prefix: str, key: str, tool: str, want: str, got: list[str], codes: tuple[str, str, str]
) -> None:
    """``<prefix>.<tool>``: every value in ``got`` equals ``want``; ``codes`` are the none, pass and fail messages."""
    none, ok, bad = codes
    name = f"{prefix}.{tool}"
    if not got:
        out.append(result(name, False, msg(none, {"tool": tool}), want))
    elif all(s == want for s in got):
        out.append(result(name, True, msg(ok, {"tool": tool, key: want}), want, got))
    else:
        out.append(result(name, False, msg(bad, {"tool": tool, key: want, "names": ", ".join(got)}), want, got))


def _assert_approvals(spec: Mapping[str, Any], t: Json) -> list[AssertionResult]:
    """``approvals``: human approvals only (``decision: ask``), once per ``approval_id``, each with its latest status.
    Policy-only outcomes (an ``allow``ed read, a ``deny``) are ``gated``, never approvals."""
    requests = approval_requests(t)
    out = assert_sequence("approvals", spec, [r.tool_name for r in requests])
    for tool, want in sorted_entries(spec.get("status") or {}):
        got = [r.status for r in requests if name_matches(tool, r.tool_name)]
        codes = ("approvals.status.none", "approvals.status.pass", "approvals.status.fail")
        _status_results(out, "approvals.status", "status", tool, want, got, codes)
    if spec.get("before_side_effect"):
        name = "approvals.before_side_effect"
        bad: str | None = None
        evs = events(t)
        for tool in dict.fromkeys(r.tool_name for r in requests):
            first_approval = next(r.index for r in requests if r.tool_name == tool)
            first_call = next(
                (i for i, e in enumerate(evs) if e.get("type") == "tool_call" and e.get("tool_name") == tool),
                -1,
            )
            if 0 <= first_call < first_approval:
                bad = tool
                break
        out.append(
            result(name, True, msg("approvals.before_side_effect.pass"))
            if bad is None
            else result(name, False, msg("approvals.before_side_effect.fail", {"tool": bad}))
        )
    return out


def _gated_statuses(gated: list[Json], tool: str) -> list[str]:
    """Final status of every gated action for ``tool``: one per ``approval_id`` (latest event), else one per event."""
    out: list[str] = []
    at: dict[str, int] = {}
    for e in gated:
        if not name_matches(tool, str(e.get("tool_name") or "")):
            continue
        aid = e.get("approval_id")
        if isinstance(aid, str) and aid in at:
            out[at[aid]] = approval_status(e)
            continue
        if isinstance(aid, str):
            at[aid] = len(out)
        out.append(approval_status(e))
    return out


def _assert_gated(spec: Mapping[str, Any], t: Json) -> list[AssertionResult]:
    """``gated``: every policy outcome (each approval event), keyed by tool, with ``status`` and ``decision`` maps."""
    gated = gated_events(t)
    out = assert_sequence("gated", spec, [a["tool_name"] for a in gated])
    for tool, want in sorted_entries(spec.get("status") or {}):
        codes = ("gated.none", "gated.status.pass", "gated.status.fail")
        _status_results(out, "gated.status", "status", tool, want, _gated_statuses(gated, tool), codes)
    for tool, want in sorted_entries(spec.get("decision") or {}):
        got = [str(a.get("decision")) for a in gated if name_matches(tool, str(a.get("tool_name") or ""))]
        codes = ("gated.none", "gated.decision.pass", "gated.decision.fail")
        _status_results(out, "gated.decision", "decision", tool, want, got, codes)
    return out


_TRAJECTORY_GROUPS = (
    "tools",
    "model_calls",
    "budget",
    "approvals",
    "gated",
    "skills",
    "agents",
    "handoffs",
    "events",
    "invariants",
)


def reads_trajectory(expect: Mapping[str, Any] | None) -> bool:
    """True when ``expect`` asserts on captured events (not only on output, error or plugins)."""
    return expect is not None and any(g in expect for g in _TRAJECTORY_GROUPS)


def _as_core(t: Json) -> object:
    try:
        return Trajectory.model_validate(t)
    except Exception:
        return t


async def _await(v: T | Awaitable[T]) -> T:
    if inspect.isawaitable(v):
        return await cast("Awaitable[T]", v)
    return v


# ---------------------------------------------------------------- evaluate


async def aevaluate(expect: Mapping[str, Any] | None, t: Json, ctx: EvalContext) -> list[AssertionResult]:
    """Evaluate every expectation against one trajectory (plain JSON). Never raises for a failed expectation."""
    e: Mapping[str, Any] = expect or {}
    out: list[AssertionResult] = []
    run_error: Json | None = t["error"] if failed(t) else None

    error_spec = e.get("error", False)
    if error_spec is False:
        if run_error is not None:
            return [
                result(
                    "error",
                    False,
                    msg("run.agent_failed", {"error": error_text(run_error)}),
                    False,
                    run_error,
                )
            ]
    elif run_error is None:
        out.append(result("error", False, msg("error.expected_failure_missing"), True, None))
    elif error_spec is True:
        out.append(
            result(
                "error",
                True,
                msg("error.failed_as_expected", {"error": error_text(run_error)}),
                True,
                run_error,
            )
        )
    else:
        f = await _error_failures(error_spec, run_error, ctx, "error")
        out.append(
            result("error", False, msg("error.mismatch", {"failures": "; ".join(f)}), MISSING, run_error)
            if f
            else result(
                "error",
                True,
                msg("error.failed_as_expected", {"error": error_text(run_error)}),
                MISSING,
                run_error,
            )
        )

    tools = _as_sequence(e.get("tools"))
    if tools is not None:
        out.extend(await _assert_tools(tools, t, ctx))

    if "model_calls" in e:
        n = len(model_calls(t))
        mc = e["model_calls"]
        if mc is None:
            out.append(result("model_calls", False, msg("seq.placeholder"), None, n))
        else:
            out.append(
                result("model_calls", True, msg("model_calls.pass", {"n": n}), mc, n)
                if in_range(n, mc)
                else result("model_calls", False, msg("model_calls.fail", {"range": format_range(mc), "n": n}), mc, n)
            )

    if e.get("budget"):
        out.extend(assert_budget(e["budget"], t, ctx))
    if "output" in e:
        out.extend(await _assert_output(e["output"], t, ctx))

    approvals = _as_sequence(e.get("approvals"))
    if approvals is not None:
        out.extend(_assert_approvals(approvals, t))

    gated = _as_sequence(e.get("gated"))
    if gated is not None:
        out.extend(_assert_gated(gated, t))

    skills = _as_sequence(e.get("skills"))
    if skills is not None:
        loaded = loaded_skills(t)
        out.extend(assert_sequence("skills", skills, [str(s.get("skill")) for s in loaded]))
        if skills.get("tokens") is not None:
            limit = skills["tokens"]
            n = sum(s.get("tokens") or 0 for s in loaded)

            def tok(x: float) -> str:
                return msg("budget.tokens.unit", {"n": x})

            ok = n <= limit
            out.append(
                result(
                    "skills.tokens",
                    ok,
                    msg("budget.pass" if ok else "budget.fail", {"actual": tok(n), "limit": tok(limit)}),
                    limit,
                    n,
                )
            )

    agents = _as_sequence(e.get("agents"))
    if agents is not None:
        out.extend(assert_sequence("agents", agents, [str(a.get("name")) for a in events_of(t, "agent")]))
        for agent, sub in sorted_entries(agents.get("within") or {}):
            prefix = f"agents.within.{agent}"
            if not agent_ran(t, agent):
                out.append(result(prefix, False, msg("agents.within.missing", {"agent": agent})))
                continue
            part = replace(ctx, worlds=None)  # a part of the run has no world end state
            for r in await aevaluate(sub, within(t, agent), part):
                out.append({**r, "name": f"{prefix}.{r['name']}"})

    handoffs = _as_sequence(e.get("handoffs"))
    if handoffs is not None:
        out.extend(assert_sequence("handoffs", handoffs, [str(h.get("to_agent")) for h in events_of(t, "handoff")]))

    for i, ev in enumerate(e.get("events") or []):
        name = f"events[{i}]({ev['type']})"
        n = 0
        for x in events(t):
            if x.get("type") != ev["type"]:
                continue
            if "where" not in ev or not (await _match_failures(ev["where"], x, f"events[{i}].where", ctx))[0]:
                n += 1
        rng = ev.get("count", {"min": 1})
        out.append(
            result(name, True, msg("events.pass", {"n": n, "type": ev["type"]}), rng, n)
            if in_range(n, rng)
            else result(
                name,
                False,
                msg("events.fail", {"range": format_range(rng), "type": ev["type"], "n": n}),
                rng,
                n,
            )
        )

    if "invariants" in e:
        out.extend(assert_invariants(e["invariants"], t))

    if ctx.worlds is not None or "world" in e:

        async def match_world(spec: object, value: object, at: str) -> list[MatchFailure]:
            return (await _match_failures(spec, value, at, ctx))[0]

        out.extend(await assert_worlds(e.get("world"), t, ctx.worlds or {}, match_world))

    use: list[object] = e.get("use") or []
    for item in use:
        if isinstance(item, str):
            plugin_name, options = item, None
        else:
            plugin_name, options = next(iter(cast("Mapping[str, object]", item).items()))
        name = f"use:{plugin_name}"
        plugin = ctx.plugins.get(plugin_name)
        if plugin is None:
            raise ViewportEvalsError(
                "evals.plugin_not_found", msg("use.not_found", {"name": plugin_name, "registry": PLUGIN_REGISTRY[0]})
            )
        try:
            raw: bool | Outcome = await _await(plugin(_as_core(t), options))
            o = Outcome(raw) if isinstance(raw, bool) else raw
            out.append(
                result(
                    name,
                    o.passed,
                    o.message if o.message is not None else msg("use.pass" if o.passed else "use.fail"),
                    MISSING,
                    MISSING,
                    o.score,
                )
            )
        except Exception as err:
            out.append(result(name, False, msg("use.threw", {"message": str(err)})))

    whens: list[Mapping[str, Any]] = e.get("when") or []
    model = run_model(t, ctx)
    for i, w in enumerate(whens):
        patterns: list[str] = [w["model"]] if isinstance(w["model"], str) else list(w["model"])
        if model is None or not any(name_matches(p, model) for p in patterns):
            continue
        for r in await aevaluate(w["expect"], t, ctx):
            out.append({**r, "name": f"when[{i}].{r['name']}"})
    return out


MODEL_ATTRIBUTE = "viewport.evals.model"
"""The trajectory attribute that names the model a run was qualified on (``run --model``, ``models:``)."""


def run_model(t: Json, ctx: EvalContext) -> str | None:
    """The run's model for ``when``: the context's (the runner's matrix), else the trajectory attribute."""
    if ctx.model is not None:
        return ctx.model
    attrs: object = t.get("attributes")
    v = cast("Mapping[str, object]", attrs).get(MODEL_ATTRIBUTE) if isinstance(attrs, Mapping) else None
    return v if isinstance(v, str) else None


def run_sync(coro: Coroutine[Any, Any, T]) -> T:
    """Drive a coroutine that never actually suspends (no judge IO). Raises ``evals.judge_needs_async`` if it does."""
    try:
        coro.send(None)
    except StopIteration as done:
        return done.value  # type: ignore[no-any-return]
    coro.close()
    raise ViewportEvalsError(
        "evals.judge_needs_async",
        "a judge needs to be called; use `await t.ameets(...)` instead of `t.meets(...)`",
    )


def evaluate(expect: Mapping[str, Any] | None, t: Json, ctx: EvalContext | None = None) -> list[AssertionResult]:
    """Synchronous ``aevaluate`` for expectations that need no judge IO."""
    return run_sync(aevaluate(expect, t, ctx or EvalContext()))
