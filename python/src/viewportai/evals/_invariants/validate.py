"""``invariant/v1`` validation through core's ``parse_invariants`` (``viewportai.core.invariants``), the same validator
HITL uses (did-you-mean included), so a document loads identically in both packages. Evals adds only what is its
own: ``{ file }`` references in ``expect.invariants`` and duplicate names across a mixed list. Identical to
``ts/src/invariants/validate.ts``.
"""

from __future__ import annotations

import re
from dataclasses import replace
from typing import TYPE_CHECKING, Any, cast

from viewportai.core import MATCHER_OPERATORS, MatcherOperator, SpecError, SpecIssue, format_value, json_type
from viewportai.core.invariants import ParsedInvariant, parse_invariants

from .._util import is_plain_object, join_path

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

SELECTOR_OPERATORS: tuple[MatcherOperator, ...] = tuple(o for o in MATCHER_OPERATORS if o != "judge")
"""Matcher operators allowed in selectors: everything but ``judge`` (an invariant must decide without IO)."""

Out = list[SpecIssue]


def type_name(v: object) -> str:
    return json_type(v)


# ---------------------------------------------------------------- core, re-rooted at an Evals path

_INDEX = re.compile(r"^\[(\d+)\]\.?")


def _reroot(path: str, root_of: Callable[[int], str]) -> str:
    m = _INDEX.match(path)
    return join_path(root_of(int(m.group(1))), path[m.end() :]) if m else join_path(root_of(-1), path)


def _parse_at(items: object, root_of: Callable[[int], str]) -> tuple[list[ParsedInvariant] | None, Out]:
    """Parse with core and move its issue paths under Evals' paths: ``[k]...`` under ``root_of(k)``, a path without
    an index (the list itself) under ``root_of(-1)``."""
    try:
        return parse_invariants(items), []
    except SpecError as err:
        return None, [replace(i, path=_reroot(i.path, root_of)) for i in err.issues]


def duplicate_name_issues(items: Sequence[object], at: str, out: Out | None = None) -> Out:
    """Second and later uses of a name, reported at that invariant's ``name``."""
    out = [] if out is None else out
    seen: set[str] = set()
    for i, inv in enumerate(items):
        name = inv.get("name") if is_plain_object(inv) else None
        if not isinstance(name, str):
            continue
        if name in seen:
            out.append(
                SpecIssue(path=f"{at}[{i}].name", code="duplicate_name", message=f'invariant "{name}" is defined twice')
            )
        else:
            seen.add(name)
    return out


def invariant_list_issues(v: object, at: str) -> Out:
    """A list of invariant documents (an ``invariants:`` key). Every issue, in document order."""
    return _parse_at(v, lambda k: at if k < 0 else f"{at}[{k}]")[1]


def invariant_issues(v: object, at: str) -> Out:
    """One invariant as given in code, validated."""
    return _parse_at([v], lambda _k: at)[1]


def is_file_ref(v: object) -> bool:
    return is_plain_object(v) and len(v) == 1 and "file" in v


def _file_ref_issues(v: Mapping[str, Any], at: str, out: Out) -> None:
    f = v["file"]
    if not isinstance(f, str) or not f:
        out.append(
            SpecIssue(
                path=join_path(at, "file"),
                code="min_length" if isinstance(f, str) else "type",
                message=f"expected a path to a YAML file with an invariants: list, got {format_value(f)}",
            )
        )


def expect_invariants_issues(v: object, at: str, out: Out) -> None:
    """``expect.invariants``: a list of invariants and ``{ file }`` references, or one ``{ file }`` reference."""
    if is_file_ref(v):
        _file_ref_issues(cast("Mapping[str, Any]", v), at, out)
        return
    if not isinstance(v, list):
        out.append(
            SpecIssue(path=at, code="type", message=f"expected a list of invariants or {{ file }}, got {type_name(v)}")
        )
        return
    items = cast("list[object]", v)
    docs: list[object] = []
    where: list[int] = []
    for i, item in enumerate(items):
        if is_file_ref(item):
            _file_ref_issues(cast("Mapping[str, Any]", item), f"{at}[{i}]", out)
        else:
            docs.append(item)
            where.append(i)
    _, issues = _parse_at(docs, lambda k: at if k < 0 else f"{at}[{where[k]}]")
    # Core reports duplicate names too; Evals reports them across the whole mixed list instead.
    out.extend(i for i in issues if i.code != "duplicate_name")
    duplicate_name_issues(items, at, out)


def invariant_warnings(items: Sequence[object], at: str) -> list[SpecIssue]:
    """Load-time warnings from core (never errors), e.g. ``invariant.uncorrelated``, under ``at``."""
    parsed, _ = _parse_at(list(items), lambda _k: at)
    return [
        SpecIssue(path=_reroot(w.path, lambda k: f"{at}[{k}]"), code=w.code, message=w.message)
        for p in parsed or []
        for w in p.warnings
    ]
