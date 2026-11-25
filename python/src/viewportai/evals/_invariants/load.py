"""Invariants from files and from code, identical rules to ``ts/src/invariants/load.ts``. A policy file is a YAML
mapping whose ``invariants:`` list is read; every other key (HITL's ``rules``, ``channels``, ...) is ignored, so Evals
asserts the same file HITL enforces."""

from __future__ import annotations

import json
import re
import warnings
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from viewportai.core import SpecError, SpecIssue, format_issue, stable_json
from viewportai.core.yaml import load_yaml

from .._errors import InvariantLoadError
from .._util import is_plain_object, join_path
from .validate import (
    invariant_issues,
    invariant_list_issues,
    invariant_warnings,
    is_file_ref,
    type_name,
)

if TYPE_CHECKING:
    from os import PathLike

Invariant = dict[str, Any]
"""An ``invariant/v1`` document: plain data with snake_case keys, exactly as written in YAML."""


class InvariantWarning(UserWarning):
    """A load-time warning about an invariant (code ``invariant.uncorrelated``): legal, but probably not intended."""


@dataclass(frozen=True, slots=True)
class ParsedInvariants:
    invariants: list[Invariant]
    warnings: list[SpecIssue] = field(default_factory=list[SpecIssue])
    """``invariant.uncorrelated`` and other load warnings, positioned in the file."""


def _locate(doc: Any, issues: Sequence[SpecIssue], file: str) -> list[SpecIssue]:
    from .._case.load import locate_issues  # noqa: PLC0415  (the case loader imports this module)

    return locate_issues(doc, issues, file)


def parse_invariants_file(text: str, file: str) -> ParsedInvariants:
    """Parse and validate a policy file's text. Raises ``InvariantLoadError`` with positioned issues."""
    doc = load_yaml(text, file=file)
    v: Any = doc.value
    issues: list[SpecIssue] = []
    if not is_plain_object(v):
        issues.append(
            SpecIssue(path="", code="type", message=f"expected a mapping with an invariants: list, got {type_name(v)}")
        )
    elif "invariants" not in v:
        issues.append(SpecIssue(path="invariants", code="required", message='missing required key "invariants"'))
    else:
        issues.extend(invariant_list_issues(v["invariants"], "invariants"))
    if issues:
        raise InvariantLoadError(_locate(doc, issues, file), code="evals.invariant_invalid", subject=file)
    invariants: list[Invariant] = v["invariants"]
    return ParsedInvariants(invariants, _locate(doc, invariant_warnings(invariants, "invariants"), file))


def load_invariants(path: str | PathLike[str]) -> list[Invariant]:
    """Read the invariants of a policy file (``policies/booking.yaml``), the same document HITL enforces. Load
    warnings (``invariant.uncorrelated``) are issued as ``InvariantWarning``."""
    file = str(path)
    parsed = parse_invariants_file(Path(file).read_text(encoding="utf-8"), file)
    for w in parsed.warnings:
        warnings.warn(format_issue(w), InvariantWarning, stacklevel=2)
    return parsed.invariants


def invariant_list(invariants: Mapping[str, Any] | Sequence[Mapping[str, Any]]) -> list[Invariant]:
    """One invariant or a list, validated. Raises ``InvariantLoadError`` (paths under ``invariants``)."""
    if isinstance(invariants, Mapping):
        items: list[Invariant] = [dict(invariants)]
        issues = invariant_issues(items[0], "invariants")
    else:
        items = [dict(i) for i in invariants]
        issues = invariant_list_issues(items, "invariants")
    if issues:
        raise InvariantLoadError(issues, code="evals.invariant_invalid", subject="invariants")
    return items


# ---------------------------------------------------------------- case files

_IDENT = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")


def _key(at: str, k: str) -> str:
    return join_path(at, k if _IDENT.match(k) else f"[{json.dumps(k, ensure_ascii=False)}]")


@dataclass(slots=True)
class ResolveResult:
    issues: list[SpecIssue] = field(default_factory=list[SpecIssue])
    """Issues positioned in the case file (no position yet) or already positioned in a policy file."""
    warnings: list[SpecIssue] = field(default_factory=list[SpecIssue])


def duplicate_names(items: Sequence[Mapping[str, Any]], at: str) -> list[SpecIssue]:
    """``invariant "x" is defined twice`` for repeated names in a resolved list, reported at ``at``."""
    seen: set[str] = set()
    out: list[SpecIssue] = []
    for inv in items:
        name = inv["name"]
        if name in seen:
            out.append(SpecIssue(path=at, code="duplicate_name", message=f'invariant "{name}" is defined twice'))
        else:
            seen.add(name)
    return out


def union_invariants(a: Sequence[Invariant], b: Sequence[Invariant]) -> list[Invariant]:
    """Union of two resolved lists: exact repeats collapse (a suite guard restated by a case), order kept."""
    seen: set[str] = set()
    out: list[Invariant] = []
    for inv in [*a, *b]:
        k = stable_json(inv)
        if k not in seen:
            seen.add(k)
            out.append(inv)
    return out


def resolve_expect_invariants(
    expect: Mapping[str, Any] | None, at: str, base_dir: str | Path, out: ResolveResult
) -> dict[str, Any] | None:
    """Replace ``{ file }`` references in a validated Expect (and its ``agents.within`` blocks) with the file's
    invariants. Paths are relative to ``base_dir`` (the case file's directory). Returns a new Expect."""
    if not is_plain_object(expect):
        return None if expect is None else expect  # type: ignore[return-value]
    nxt: dict[str, Any] = dict(expect)
    raw = expect.get("invariants")
    if "invariants" in expect:
        where = _key(at, "invariants")
        single = is_file_ref(raw)
        items: list[Any] = [raw] if single else list(cast("list[Any]", raw))
        resolved: list[Invariant] = []
        referenced = False
        for i, item in enumerate(items):
            item_at = where if single else f"{where}[{i}]"
            if not (is_file_ref(item) and isinstance(item["file"], str)):
                resolved.append(item)
                out.warnings.extend(
                    SpecIssue(path=item_at, code=w.code, message=w.message) for w in invariant_warnings([item], where)
                )
                continue
            referenced = True
            path = Path(base_dir) / item["file"]
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                out.issues.append(
                    SpecIssue(
                        path=_key(item_at, "file"),
                        code="file_missing",
                        message=f'cannot read invariants file "{item["file"]}"',
                    )
                )
                continue
            try:
                parsed = parse_invariants_file(text, str(path))
            except SpecError as err:
                out.issues.extend(err.issues)
                continue
            resolved.extend(parsed.invariants)
            out.warnings.extend(parsed.warnings)
        if referenced:
            out.issues.extend(duplicate_names(resolved, where))
        nxt["invariants"] = resolved
    agents = expect.get("agents")
    if is_plain_object(agents) and is_plain_object(agents.get("within")):
        base = _key(_key(at, "agents"), "within")
        within = {
            name: resolve_expect_invariants(sub, _key(base, name), base_dir, out)
            for name, sub in agents["within"].items()
        }
        nxt["agents"] = {**agents, "within": within}
    return nxt
