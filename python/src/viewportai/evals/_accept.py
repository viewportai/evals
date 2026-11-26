"""``--accept``: fill ``~`` placeholders in ``expect`` from what a run actually did, then let the diff be the review.
Fills ``<group>.exactly``, ``model_calls`` and ``budget.*`` rounded up with headroom. Never touches a written value.
Every other byte survives: core's loader locates each ``~``, the value is spliced in as flow YAML, and the result is
re-parsed and checked. Same rules and bytes as ts/src/cli/accept.ts."""

from __future__ import annotations

import copy
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final

from viewportai.core import PathSegment, deep_equal
from viewportai.core.yaml import load_yaml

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
from ._yaml_write import flow_value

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


_NULL_TOKEN: Final = re.compile(r"(?:~|null|Null|NULL)(?=[ \r\n,\]}]|$)")
"""A null placeholder as written: ``~``, ``null`` (any case core reads as null), then the end of the scalar."""
_EMPTY: Final = re.compile(r" *(?:#|\r?\n|$)")
"""An empty value (``key:`` with nothing after it but spaces or a comment)."""


def fill_placeholders(
    text: str, fills: Sequence[tuple[Sequence[PathSegment], object]], *, file: str | None = None
) -> tuple[str, list[int]]:
    """Write each fill's value in place of the null placeholder at its path, editing only those bytes.

    A path whose value is not null, not written as ``~``, ``null`` or nothing (an alias, a tag, an anchor), or
    missing is left alone. Returns the new text and the indexes of the fills applied. The result is re-parsed with
    core and must equal the original value with exactly those fills set. Same bytes as ``fillPlaceholders`` in TS.
    """
    doc = load_yaml(text, file=file)
    # Core reports positions in the text after dropping one leading BOM and reading CRLF as LF: map them back.
    starts = [1 if text.startswith("\ufeff") else 0]
    starts.extend(i + 1 for i in range(starts[0], len(text)) if text[i] == "\n")
    edits: list[tuple[int, int, str, int]] = []
    for index, (path, value) in enumerate(fills):
        if not _holds_null(doc.value, path):
            continue
        pos = doc.locate(path)
        if pos is None:
            continue
        at = starts[pos.line - 1] + pos.column - 1
        token = _NULL_TOKEN.match(text, at, min(at + 5, len(text)))
        if token and _preceded_by_indicator(text, at):
            edits.append((at, len(token.group()), flow_value(value), index))
        elif at > 0 and text[at - 1] in ":-" and _EMPTY.match(text, at):
            edits.append((at, 0, f" {flow_value(value)}", index))
    # From the end backwards, so earlier offsets stay valid.
    edits.sort(key=lambda e: -e[0])
    out = text
    for at, length, insert, _ in edits:
        out = out[:at] + insert + out[at + length :]
    filled = sorted(e[3] for e in edits)
    expected = copy.deepcopy(doc.value)
    for i in filled:
        _set_in(expected, fills[i][0], fills[i][1])
    again = load_yaml(out, file=file)
    if not deep_equal(again.value, expected):
        raise RuntimeError(
            f"accept: filling {file or 'the document'} changed more than its placeholders; nothing was written"
        )
    return out, filled


def _holds_null(root: object, path: Sequence[PathSegment]) -> bool:
    node: Any = root
    for seg in path:
        if isinstance(node, list):
            if not isinstance(seg, int) or not 0 <= seg < len(node):  # pyright: ignore[reportUnknownArgumentType]
                return False
        elif not isinstance(node, dict) or seg not in node:
            return False
        node = node[seg]  # pyright: ignore[reportUnknownVariableType, reportCallIssue, reportArgumentType]
    return node is None


def _set_in(root: Any, path: Sequence[PathSegment], value: object) -> None:
    node = root
    for seg in path[:-1]:
        node = node[seg]
    node[path[-1]] = copy.deepcopy(value)


def _preceded_by_indicator(text: str, at: int) -> bool:
    """The placeholder follows ``key:``, ``-``, ``,``, ``[`` or ``{`` (across spaces and line breaks), so no tag or
    anchor is on it."""
    i = at - 1
    while i >= 0 and text[i] in " \n\r":
        i -= 1
    return i >= 0 and text[i] in ":-,[{"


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
        # newline="" keeps CRLF as written, so only the placeholders change.
        with open(file, encoding="utf-8", newline="") as f:
            text = f.read()
        value: Any = load_yaml(text, file=file).value
        suite = isinstance(value, dict) and isinstance(value.get("cases"), list)  # pyright: ignore[reportUnknownMemberType]
        fills: list[tuple[Sequence[PathSegment], object]] = []
        labels: list[str] = []
        for lc, t in entries:
            base: list[PathSegment] = ["cases", lc.index, "expect"] if suite else ["expect"]
            for path, v in placeholder_values(t, prices=prices, headroom=headroom).items():
                fills.append(([*base, *path.split(".")], v))
                labels.append(f"{lc.case['id']}.expect.{path}")
        out, filled = fill_placeholders(text, fills, file=file)
        if filled:
            with open(file, "w", encoding="utf-8", newline="") as f:
                f.write(out)
            results.append(AcceptResult(file, [labels[i] for i in filled]))
    return results
