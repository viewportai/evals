"""SequenceExpect: one vocabulary over a stream of names (tools, agents, skills, handoffs, approvals)."""

from __future__ import annotations

import re
from functools import lru_cache
from typing import TYPE_CHECKING, Any

from viewportai.core import compile_matcher, format_range, in_range

from .._messages import msg, names, noun, sequence
from .result import AssertionResult, result, round4, sorted_entries

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence


GLOB_CHARS = re.compile(r"[*?\[\\]")
r"""An expected name is a glob (core's ``glob`` operator: ``mcp__crm__*``) when it has ``*``, ``?``, ``[`` or ``\``."""


@lru_cache(maxsize=1024)
def _glob(pattern: str) -> Any:
    return compile_matcher({"glob": pattern})


def name_matches(pattern: str, name: str) -> bool:
    """``pattern`` names ``name``: equal, or a glob that matches it whole."""
    return _glob(pattern).match(name).passed if GLOB_CHARS.search(pattern) else pattern == name


def _pairs_up(want: Sequence[str], seq: Sequence[str]) -> bool:
    """Every expected name (or glob) pairs with its own actual name and none are left over (bipartite matching)."""
    if len(want) != len(seq):
        return False
    owner: list[int | None] = [None] * len(seq)

    def assign(i: int, seen: set[int]) -> bool:
        for j, n in enumerate(seq):
            if j in seen or not name_matches(want[i], n):
                continue
            seen.add(j)
            prev = owner[j]
            if prev is None or assign(prev, seen):
                owner[j] = i
                return True
        return False

    return all(assign(i, set()) for i in range(len(want)))


def _lcs(a: Sequence[str], b: Sequence[str]) -> int:
    row = [0] * (len(b) + 1)
    for i in range(1, len(a) + 1):
        prev = 0
        for j in range(1, len(b) + 1):
            tmp = row[j]
            row[j] = prev + 1 if name_matches(a[i - 1], b[j - 1]) else max(row[j], row[j - 1])
            prev = tmp
    return row[len(b)]


def assert_sequence(group: str, spec: Mapping[str, Any], seq: Sequence[str]) -> list[AssertionResult]:
    """Evaluate a SequenceExpect over ``seq``. Keys are checked in schema order, regardless of authoring order."""
    out: list[AssertionResult] = []
    actual = list(seq)

    def name(k: str) -> str:
        return f"{group}.{k}"

    if spec.get("called") is not None:
        called: list[str] = spec["called"]
        missing = [n for n in called if not any(name_matches(n, s) for s in seq)]
        out.append(
            result(
                name("called"),
                False,
                msg("seq.called.fail", {"names": names(missing), "sequence": sequence(seq)}),
                called,
                actual,
            )
            if missing
            else result(name("called"), True, msg("seq.called.pass", {"names": names(called)}), called, actual)
        )
    if spec.get("not_called") is not None:
        nc: list[str] = spec["not_called"]
        hit = [n for n in nc if any(name_matches(n, s) for s in seq)]
        out.append(
            result(
                name("not_called"),
                False,
                msg("seq.not_called.fail", {"names": names(hit), "sequence": sequence(seq)}),
                nc,
                actual,
            )
            if hit
            else result(name("not_called"), True, msg("seq.not_called.pass", {"names": names(nc)}), nc, actual)
        )
    if spec.get("in_order") is not None:
        io: list[str] = spec["in_order"]
        i = 0
        for s in seq:
            if i < len(io) and name_matches(io[i], s):
                i += 1
        score = round4(_lcs(io, seq) / len(io)) if io else 1
        out.append(
            result(name("in_order"), True, msg("seq.in_order.pass", {"names": names(io)}), io, actual, score)
            if i == len(io)
            else result(
                name("in_order"),
                False,
                msg("seq.in_order.fail", {"names": names(io), "n": i, "sequence": sequence(seq)}),
                io,
                actual,
                score,
            )
        )
    if "exactly" in spec:
        want: list[str] | None = spec["exactly"]
        if want is None:
            out.append(result(name("exactly"), False, msg("seq.placeholder"), None, actual))
        else:
            same = len(want) == len(actual) and all(name_matches(w, a) for w, a in zip(want, actual, strict=True))
            total = len(want) + len(seq)
            score = 1 if total == 0 else round4((2 * _lcs(want, seq)) / total)
            out.append(
                result(
                    name("exactly"),
                    True,
                    msg("seq.exactly.pass", {"sequence": sequence(seq)}),
                    want,
                    actual,
                    score,
                )
                if same
                else result(
                    name("exactly"),
                    False,
                    msg("seq.exactly.fail", {"expected": sequence(want), "sequence": sequence(seq)}),
                    want,
                    actual,
                    score,
                )
            )
    if spec.get("unordered") is not None:
        un: list[str] = spec["unordered"]
        same = _pairs_up(un, seq)
        out.append(
            result(name("unordered"), True, msg("seq.unordered.pass", {"names": names(un)}), un, actual)
            if same
            else result(
                name("unordered"),
                False,
                msg("seq.unordered.fail", {"names": names(un), "sequence": sequence(seq)}),
                un,
                actual,
            )
        )
    if spec.get("only") is not None:
        only: list[str] = spec["only"]
        extra = list(dict.fromkeys(n for n in seq if not any(name_matches(o, n) for o in only)))
        out.append(
            result(name("only"), False, msg("seq.only.fail", {"names": names(extra)}), only, actual)
            if extra
            else result(name("only"), True, msg("seq.only.pass", {"names": names(only)}), only, actual)
        )
    for k, pick in (("first", seq[0] if seq else None), ("last", seq[-1] if seq else None)):
        w = spec.get(k)
        if w is None:
            continue
        out.append(
            result(name(k), True, msg(f"seq.{k}.pass", {"name": w}), w, pick)
            if pick is not None and name_matches(w, pick)
            else result(
                name(k),
                False,
                msg(f"seq.{k}.fail", {"name": w, "actual": pick if pick is not None else "(none)"}),
                w,
                pick,
            )
        )
    if spec.get("count") is not None:
        n = len(seq)
        rng = spec["count"]
        out.append(
            result(name("count"), True, msg("seq.count.pass", {"n": n, "noun": noun(group)}), rng, n)
            if in_range(n, rng)
            else result(
                name("count"),
                False,
                msg("seq.count.fail", {"range": format_range(rng), "noun": noun(group), "n": n}),
                rng,
                n,
            )
        )
    if spec.get("counts") is not None:
        for nm, rng in sorted_entries(spec["counts"]):
            c = sum(1 for s in seq if name_matches(nm, s))
            out.append(
                result(f"{group}.counts.{nm}", True, msg("seq.counts.pass", {"name": nm, "n": c}), rng, c)
                if in_range(c, rng)
                else result(
                    f"{group}.counts.{nm}",
                    False,
                    msg("seq.counts.fail", {"name": nm, "range": format_range(rng), "n": c}),
                    rng,
                    c,
                )
            )
    return out
