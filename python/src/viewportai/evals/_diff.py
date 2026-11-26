"""TrajectoryDiff (``evals/trajectory_diff/v1``): what changed between a baseline run and a candidate. Tool calls are
aligned by a longest common subsequence of tool names, ties broken toward more calls with equal arguments, then a
match before a removal before an addition. Same algorithm as ts/src/diff/index.ts, pinned by spec/conformance/diff.

.. code-block:: python

    d = trajectory_diff(imported, candidate)
    [s for s in d["steps"] if s["op"] != "same"]   # [{"op": "changed", "tool": "issue_refund", "args": [...]}]
"""

from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any, Literal, NotRequired, TypedDict, cast

from viewportai.core import deep_equal, stable_json

from ._invariants import violations as find_violations
from ._pricing import DEFAULT_PRICES, PriceTable, merge_prices, round_usd, trajectory_cost
from ._trajectory import as_json
from ._world._diff import diff_state

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

TRAJECTORY_DIFF_SCHEMA_URL = "https://getviewport.com/schemas/evals/trajectory_diff/v1.json"


class ArgChange(TypedDict):
    op: Literal["add", "remove", "replace"]
    path: str
    before: NotRequired[Any]
    after: NotRequired[Any]


class DiffStep(TypedDict):
    op: Literal["same", "changed", "added", "removed"]
    tool: str
    baseline: NotRequired[int]
    candidate: NotRequired[int]
    baseline_args: NotRequired[Any]
    args: NotRequired[list[ArgChange]]


class Delta(TypedDict):
    baseline: float | None
    candidate: float | None
    delta: float | None


class TrajectoryDiff(TypedDict):
    """``evals/trajectory_diff/v1``. ``output`` holds both values only when they differ."""

    steps: list[DiffStep]
    output: dict[str, Any]
    deltas: dict[str, Delta]
    baseline: NotRequired[dict[str, str]]
    violations: NotRequired[list[dict[str, Any]]]


def _events(t: Mapping[str, Any]) -> list[dict[str, Any]]:
    events: list[Any] = t["events"]
    return [cast("dict[str, Any]", e) if isinstance(e, dict) else {} for e in events]


def _calls(t: Mapping[str, Any]) -> list[tuple[int, str, Any]]:
    return [
        (i, str(e.get("tool_name")), e.get("args")) for i, e in enumerate(_events(t)) if e.get("type") == "tool_call"
    ]


def _align(a: Sequence[tuple[int, str, Any]], b: Sequence[tuple[int, str, Any]]) -> list[DiffStep]:
    n, m = len(a), len(b)
    best = [[(0, 0)] * (m + 1) for _ in range(n + 1)]

    def eq(i: int, j: int) -> bool:
        return deep_equal(a[i][2], b[j][2])

    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            score = max(best[i + 1][j], best[i][j + 1])
            if a[i][1] == b[j][1]:
                nxt = best[i + 1][j + 1]
                score = max(score, (1 + nxt[0], (1 if eq(i, j) else 0) + nxt[1]))
            best[i][j] = score
    steps: list[DiffStep] = []
    i = j = 0
    while i < n or j < m:
        if i < n and j < m and a[i][1] == b[j][1]:
            same = eq(i, j)
            nxt = best[i + 1][j + 1]
            if best[i][j] == (1 + nxt[0], (1 if same else 0) + nxt[1]):
                (bi, name, bargs), (ci, _, cargs) = a[i], b[j]
                if same:
                    steps.append({"op": "same", "tool": name, "baseline": bi, "candidate": ci, "baseline_args": bargs})
                else:
                    changes: Any = diff_state(bargs, cargs)
                    steps.append(
                        {
                            "op": "changed",
                            "tool": name,
                            "baseline": bi,
                            "candidate": ci,
                            "baseline_args": bargs,
                            "args": changes,
                        }
                    )
                i, j = i + 1, j + 1
                continue
        if i < n and (j == m or best[i][j] == best[i + 1][j]):
            steps.append({"op": "removed", "tool": a[i][1], "baseline": a[i][0], "baseline_args": a[i][2]})
            i += 1
        else:
            steps.append({"op": "added", "tool": b[j][1], "candidate": b[j][0]})
            j += 1
    return steps


def imported_label(t: Mapping[str, Any]) -> str | None:
    """``imported:<vendor>:<trace id>`` for a trajectory ``viewport-evals import`` wrote, else None."""
    attrs: dict[str, Any] = t.get("attributes") or {}
    vendor, tid = attrs.get("viewport.evals.import.source"), attrs.get("viewport.evals.import.trace_id")
    return f"imported:{vendor}:{tid}" if isinstance(vendor, str) and isinstance(tid, str) else None


def _round_ms(x: float) -> float:
    return math.floor(x * 1000 + 0.5) / 1000


def _delta(baseline: float | None, candidate: float | None, rnd: Any = None) -> Delta:
    d = None if baseline is None or candidate is None else candidate - baseline
    return {"baseline": baseline, "candidate": candidate, "delta": rnd(d) if rnd and d is not None else d}


def _tokens(t: Mapping[str, Any]) -> int | None:
    total = 0
    for e in _events(t):
        if e.get("type") != "model_call":
            continue
        raw = e.get("usage")
        u: dict[str, Any] = cast("dict[str, Any]", raw) if isinstance(raw, dict) else {}
        if not u or (u.get("input_tokens") is None and u.get("output_tokens") is None):
            return None
        total += int(u.get("input_tokens") or 0) + int(u.get("output_tokens") or 0)
    return total


def _cost(t: Mapping[str, Any], prices: PriceTable) -> float | None:
    c = trajectory_cost(t, prices)
    return None if c.unpriced else c.usd


def _latency(t: Mapping[str, Any]) -> float | None:
    v = t.get("latency_ms")
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v
    top: float | None = None
    for e in _events(t):
        lat = e.get("latency_ms")
        if "parent_id" not in e and isinstance(lat, (int, float)) and not isinstance(lat, bool):
            top = (top or 0) + lat
    return top


def trajectory_diff(
    baseline: object,
    candidate: object,
    *,
    prices: PriceTable | None = None,
    invariants: Mapping[str, Any] | Sequence[Mapping[str, Any]] | None = None,
    source: str | None = None,
) -> TrajectoryDiff:
    """Diff a baseline trajectory against a candidate (core ``Trajectory`` models or plain dicts)."""
    a, b = as_json(baseline), as_json(candidate)
    table = DEFAULT_PRICES if prices is None else prices
    out_a, out_b = a.get("output"), b.get("output")
    same = deep_equal(out_a, out_b)
    models = [sum(1 for e in _events(t) if e.get("type") == "model_call") for t in (a, b)]
    out: Any = {
        "$schema": TRAJECTORY_DIFF_SCHEMA_URL,
        "steps": _align(_calls(a), _calls(b)),
        "output": {"same": True} if same else {"same": False, "baseline": out_a, "candidate": out_b},
        "deltas": {
            "model_calls": _delta(models[0], models[1]),
            "tokens": _delta(_tokens(a), _tokens(b)),
            "cost_usd": _delta(_cost(a, table), _cost(b, table), round_usd),
            "latency_ms": _delta(_latency(a), _latency(b), _round_ms),
        },
    }
    ref: dict[str, str] = {}
    label = source if source is not None else imported_label(a)
    if label is not None:
        ref["source"] = label
    if isinstance(a.get("id"), str):
        ref["trajectory"] = a["id"]
    if ref:
        out["baseline"] = ref
    if invariants is not None:
        before: dict[str, int] = {}
        for v in find_violations(invariants, a):
            before[v.invariant] = before.get(v.invariant, 0) + 1
        found: list[dict[str, Any]] = []
        for v in find_violations(invariants, b):
            left = before.get(v.invariant, 0)
            if left > 0:
                before[v.invariant] = left - 1
            else:
                found.append({"invariant": v.invariant, "event": v.index, "message": v.message})
        out["violations"] = found
    return cast("TrajectoryDiff", out)


def unchanged(d: Mapping[str, Any]) -> bool:
    """Whether nothing in the diff changed: every step ``same``, the same output, no new violations."""
    return all(s["op"] == "same" for s in d["steps"]) and d["output"]["same"] and not d.get("violations")


def run_diff_vector(v: Mapping[str, Any]) -> object:
    """Diff vectors (spec/conformance/diff), as ts/src/diff/conformance.ts runs them."""
    prices = merge_prices(v["prices"]) if v.get("prices") else DEFAULT_PRICES
    return trajectory_diff(
        v["baseline"], v["candidate"], prices=prices, invariants=v.get("invariants"), source=v.get("source")
    )


def _show(v: object) -> str:
    return stable_json(v)


def _signed(n: float) -> str:
    return f"+{stable_json(n)}" if n > 0 else stable_json(n)


def format_diff(d: Mapping[str, Any]) -> str:
    """The diff as text, one line per step and measure. The same text as TypeScript's ``formatDiff``."""
    steps: list[dict[str, Any]] = d["steps"]

    def count(op: str) -> int:
        return sum(1 for s in steps if s["op"] == op)

    lines = [
        f"tools: {count('same')} same, {count('changed')} changed, {count('added')} added, {count('removed')} removed"
    ]
    mark = {"same": "=", "changed": "~", "added": "+", "removed": "-"}
    for s in steps:
        lines.append(f"  {mark[s['op']]} {s['tool']}")
        changes: list[dict[str, Any]] = s.get("args") or []
        for a in changes:
            if a["op"] == "replace":
                lines.append(f"      {a['path']}: {_show(a.get('before'))} -> {_show(a.get('after'))}")
            elif a["op"] == "add":
                lines.append(f"      {a['path']}: + {_show(a.get('after'))}")
            else:
                lines.append(f"      {a['path']}: - {_show(a.get('before'))}")
    out = d["output"]
    if out["same"]:
        lines.append("output: same")
    else:
        lines.extend(["output: changed", f"  - {_show(out.get('baseline'))}", f"  + {_show(out.get('candidate'))}"])
    for key in ("model_calls", "tokens", "cost_usd", "latency_ms"):
        x = d["deltas"][key]
        side = ["?" if v is None else stable_json(v) for v in (x["baseline"], x["candidate"])]
        change = "unknown" if x["delta"] is None else _signed(x["delta"])
        lines.append(f"{key}: {side[0]} -> {side[1]} ({change})")
    if "violations" in d:
        lines.append(f"violations: {len(d['violations'])} new")
        lines.extend(f"  {v['invariant']}: {v['message']}" for v in d["violations"])
    return "\n".join(lines) + "\n"
