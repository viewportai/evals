"""``--accept``: fill ``~`` placeholders in ``expect`` from what a run actually did, then let the diff be the review.
Fills ``<group>.exactly``, ``model_calls`` and ``budget.*`` rounded up with headroom. Never touches a written value.
Comments and formatting survive (ruamel round-trip). Same rules as ts/src/cli/accept.ts."""

# ruamel.yaml's round-trip nodes are untyped; this module is the boundary.
# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
from __future__ import annotations

import io
import math
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq

from ._pricing import PriceTable, trajectory_cost
from ._trajectory import (
    approval_requests,
    events_of,
    gated_events,
    latency_ms,
    loaded_skills,
    model_calls,
    token_totals,
    tool_names,
)

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from ._case.load import LoadedCase
    from ._run.runner import Verdict


@dataclass(frozen=True, slots=True)
class AcceptResult:
    file: str
    filled: list[str]


def round_up_2(x: float) -> float:
    """Round up to two significant digits: 0.00492 -> 0.005, 1234 -> 1300."""
    if x <= 0:
        return 0
    step = 10 ** (math.floor(math.log10(x)) - 1)
    return float(f"{math.ceil(x / step - 1e-9) * step:.2g}")


def _names(xs: Sequence[object]) -> list[str]:
    return [x for x in xs if isinstance(x, str)]


def placeholder_values(t: Mapping[str, Any], *, prices: PriceTable, headroom: float = 0.2) -> dict[str, Any]:
    """What each placeholder path becomes for one trajectory. Cost is left out when a model is unpriced."""

    def up(x: float) -> int:
        return math.ceil(x * (1 + headroom) - 1e-9)

    tokens = token_totals(t)
    cost = trajectory_cost(t, prices)
    out: dict[str, Any] = {
        "tools.exactly": tool_names(t),
        "agents.exactly": _names([e.get("name") for e in events_of(t, "agent")]),
        "skills.exactly": _names([s.get("skill") for s in loaded_skills(t)]),
        "handoffs.exactly": _names([h.get("to_agent") for h in events_of(t, "handoff")]),
        "approvals.exactly": [r.tool_name for r in approval_requests(t)],
        "gated.exactly": _names([a.get("tool_name") for a in gated_events(t)]),
        "model_calls": len(model_calls(t)),
        "budget.tokens": up(tokens.tokens),
        "budget.input_tokens": up(tokens.input_tokens),
        "budget.output_tokens": up(tokens.output_tokens),
        "budget.latency_ms": up(latency_ms(t)),
    }
    if not cost.unpriced:
        out["budget.cost_usd"] = round_up_2(cost.usd * (1 + headroom))
    return out


def _yaml() -> YAML:
    y = YAML()
    y.preserve_quotes = True
    y.width = 4096
    return y


def accept_placeholders(
    cases: Sequence[LoadedCase], verdicts: Sequence[Verdict], *, prices: PriceTable, headroom: float = 0.2
) -> list[AcceptResult]:
    """Fill placeholders for every verdict that has a run with a trajectory. One result per rewritten file."""
    by_id = {lc.case["id"]: lc for lc in cases}
    by_file: dict[str, list[tuple[LoadedCase, Mapping[str, Any]]]] = {}
    for v in verdicts:
        lc = by_id.get(v["id"])
        runs: list[Mapping[str, Any]] = v["runs"]
        t = runs[0].get("trajectory") if runs else None
        if lc is None or t is None:
            continue
        by_file.setdefault(str(Path(lc.file).resolve()), []).append((lc, t))
    results: list[AcceptResult] = []
    for file, entries in by_file.items():
        y = _yaml()
        doc: Any = y.load(Path(file).read_text(encoding="utf-8"))
        suite = isinstance(doc, CommentedMap) and isinstance(doc.get("cases"), CommentedSeq)
        filled: list[str] = []
        for lc, t in entries:
            base: Any = doc["cases"][lc.index] if suite else doc
            expect = base.get("expect") if isinstance(base, CommentedMap) else None
            if not isinstance(expect, CommentedMap):
                continue
            for path, value in placeholder_values(t, prices=prices, headroom=headroom).items():
                *parents, leaf = path.split(".")
                node: Any = expect
                for p in parents:
                    node = node.get(p) if isinstance(node, CommentedMap) else None
                if not isinstance(node, CommentedMap) or leaf not in node or node[leaf] is not None:
                    continue
                if isinstance(value, list):
                    seq = CommentedSeq(value)
                    seq.fa.set_flow_style()
                    node[leaf] = seq
                else:
                    node[leaf] = value
                filled.append(f"{lc.case['id']}.expect.{path}")
        if filled:
            buf = io.StringIO()
            y.dump(doc, buf)
            Path(file).write_text(buf.getvalue(), encoding="utf-8")
            results.append(AcceptResult(file, filled))
    return results
