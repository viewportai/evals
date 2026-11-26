"""``expect.baseline``: assertions on the TrajectoryDiff between a run and its baseline, the imported trajectory the
fixture keeps (DESIGN 20.3). Results come after every other group: ``baseline.tools``, ``baseline.output``,
``baseline.cost_usd``. Twin of ts/src/expect/baseline.ts."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .._diff import trajectory_diff
from .._messages import msg, usd
from .._pricing import round_usd
from .evaluate import aevaluate
from .result import result

if TYPE_CHECKING:
    from collections.abc import Mapping

    from .evaluate import EvalContext
    from .result import AssertionResult


def _change(s: Mapping[str, Any]) -> str:
    if s["op"] == "added":
        return f"+ {s['tool']}"
    if s["op"] == "removed":
        return f"- {s['tool']}"
    changes: list[Mapping[str, Any]] = s.get("args") or []
    paths = ", ".join(str(a["path"]) for a in changes)
    return f"~ {s['tool']} ({paths})"


def _limit(base: float, max_increase: float | str) -> tuple[float, str]:
    if isinstance(max_increase, str):
        pct = float(max_increase[:-1])
        return round_usd(base * (1 + pct / 100)), max_increase
    return round_usd(base + max_increase), usd(max_increase)


async def assert_baseline(
    spec: Mapping[str, Any] | None,
    t: Mapping[str, Any],
    baseline: Mapping[str, Any] | None,
    ctx: EvalContext,
) -> list[AssertionResult]:
    """The ``baseline.*`` results for one run; an empty list without ``expect.baseline``."""
    if spec is None:
        return []
    keys = [k for k in ("tools", "output", "cost_usd") if spec.get(k) is not None]
    if baseline is None:
        return [result(f"baseline.{k}", False, msg("baseline.missing")) for k in keys]
    d = trajectory_diff(baseline, t, prices=ctx.prices)
    out: list[AssertionResult] = []
    steps: list[Any] = list(d["steps"])
    if spec.get("tools") is not None:
        changed = [s for s in steps if s["op"] != "same"]

        def side(name: str) -> list[str]:
            return [s["tool"] for s in steps if name in s]

        total = len(side("baseline")) + len(side("candidate"))
        score = 1 if total == 0 else (2 * (len(steps) - len(changed))) / total
        if not changed:
            out.append(result("baseline.tools", True, msg("baseline.tools.pass", {"n": len(steps)}), score=score))
        else:
            message = msg("baseline.tools.fail", {"changes": ", ".join(_change(s) for s in changed)})
            out.append(result("baseline.tools", False, message, side("baseline"), side("candidate"), score))
    if spec.get("output") is not None:
        for r in await aevaluate({"output": spec["output"]}, t, ctx):
            out.append({**r, "name": f"baseline.{r['name']}"})
    if spec.get("cost_usd") is not None:
        cost = d["deltas"]["cost_usd"]
        base, candidate = cost["baseline"], cost["candidate"]
        if base is None or candidate is None:
            side_name = "baseline" if base is None else "run"
            out.append(result("baseline.cost_usd", False, msg("baseline.cost_usd.unknown", {"side": side_name})))
        else:
            limit, allowance = _limit(base, spec["cost_usd"]["max_increase"])
            slots = {"actual": usd(candidate), "limit": usd(limit), "baseline": usd(base), "allowance": allowance}
            ok = candidate <= limit
            key = "baseline.cost_usd.pass" if ok else "baseline.cost_usd.fail"
            out.append(result("baseline.cost_usd", ok, msg(key, slots), limit, candidate))
    return out
