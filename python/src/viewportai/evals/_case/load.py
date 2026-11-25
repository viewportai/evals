"""Load case files: YAML 1.2 through core's loader (positions, duplicate-key and merge-key errors), strict
validation, ids filled from the file stem, suite defaults merged. Identical rules to ts/src/case/load.ts."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any

from viewportai.core import PathSegment, SpecIssue
from viewportai.core.yaml import load_yaml

from .._errors import CaseLoadError
from .._invariants.load import ResolveResult, duplicate_names, resolve_expect_invariants, union_invariants
from .._util import is_plain_object
from .validate import case_file_issues

Case = dict[str, Any]
"""A case document (``evals/case/v1``): plain data with snake_case keys, exactly as written in YAML."""


@dataclass(frozen=True, slots=True)
class LoadedCase:
    case: Case
    file: str
    """Path of the YAML file as given (relative to the working directory when loaded through a glob)."""
    index: int = 0
    """Index of the case inside a suite file, or 0."""
    warnings: tuple[SpecIssue, ...] = ()
    """Load warnings (``invariant.uncorrelated``), positioned."""


def file_stem(file: str) -> str:
    """``refund-happy-path.yaml`` -> ``refund-happy-path``."""
    base = re.split(r"[\\/]", file)[-1]
    return re.sub(r"\.(ya?ml)$", "", base, flags=re.IGNORECASE)


_SEG = re.compile(r'([A-Za-z_$][A-Za-z0-9_$]*)|\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]')


def path_segments(path: str) -> list[PathSegment]:
    """``expect.tools.calls[0]["odd key"]`` -> ``["expect", "tools", "calls", 0, "odd key"]``."""
    out: list[PathSegment] = []
    for m in _SEG.finditer(path):
        if m.group(1) is not None:
            out.append(m.group(1))
        elif m.group(2) is not None:
            out.append(int(m.group(2)))
        else:
            out.append(json.loads(m.group(3)))
    return out


_SEQUENCE_GROUPS = ("tools", "approvals", "gated", "skills", "agents", "handoffs")
_NEGATIVE_KEYS = ("not_called",)


def _as_object(v: object) -> dict[str, Any]:
    if isinstance(v, list):
        return {"called": v}
    return dict(v) if isinstance(v, Mapping) else {}  # pyright: ignore[reportUnknownArgumentType]


def merge_expect(base: Mapping[str, Any] | None, own: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Suite-level expectations under a case's own: one level deep per group, negative lists union."""
    if not base:
        return dict(own) if own is not None else None
    if not own:
        return dict(base)
    out: dict[str, Any] = {**base, **own}
    for g in _SEQUENCE_GROUPS:
        if g not in base or g not in own:
            continue
        b, o = _as_object(base[g]), _as_object(own[g])
        merged: dict[str, Any] = {**b, **o}
        for k in _NEGATIVE_KEYS:
            if isinstance(b.get(k), list) and isinstance(o.get(k), list):
                merged[k] = list(dict.fromkeys([*b[k], *o[k]]))
        out[g] = merged
    if base.get("budget") is not None and own.get("budget") is not None:
        out["budget"] = {**base["budget"], **own["budget"]}
    if base.get("use") is not None and own.get("use") is not None:
        out["use"] = [*base["use"], *own["use"]]
    if base.get("events") is not None and own.get("events") is not None:
        out["events"] = [*base["events"], *own["events"]]
    if base.get("world") is not None and own.get("world") is not None:
        out["world"] = _merge_world_expect(base["world"], own["world"])
    # Invariants union (like not_called), so a suite guard can never be silently dropped. Lists are resolved by then.
    if isinstance(base.get("invariants"), list) and isinstance(own.get("invariants"), list):
        out["invariants"] = union_invariants(base["invariants"], own["invariants"])
    return out


def _merge_world_expect(base: Mapping[str, Any], own: Mapping[str, Any]) -> dict[str, Any]:
    """Per world: the case's keys replace the suite's, except ``not_changed``, which unions (like ``not_called``)."""
    out: dict[str, Any] = dict(base)
    for name, o in own.items():
        b = base.get(name)
        if b is None:
            out[name] = o
            continue
        m = {**b, **o}
        if b.get("not_changed") is not None and o.get("not_changed") is not None:
            m["not_changed"] = list(dict.fromkeys([*b["not_changed"], *o["not_changed"]]))
        out[name] = m
    return out


def apply_defaults(c: Mapping[str, Any], d: Mapping[str, Any] | None) -> Case:
    if not d:
        return dict(c)
    rest = {k: v for k, v in d.items() if k not in ("expect", "tags", "world")}
    merged: Case = {**rest, **c}
    # A case's world of the same name replaces the suite's; the others are inherited.
    if "world" in d or "world" in c:
        merged["world"] = {**(d.get("world") or {}), **(c.get("world") or {})}
    expect = merge_expect(d.get("expect"), c.get("expect"))
    if expect is not None:
        merged["expect"] = expect
    tags = list(dict.fromkeys([*(d.get("tags") or []), *(c.get("tags") or [])]))
    if tags:
        merged["tags"] = tags
    if "pass_threshold" in c:
        merged.pop("min_passes", None)
    if "min_passes" in c:
        merged.pop("pass_threshold", None)
    return merged


def sort_by_position(issues: Sequence[SpecIssue]) -> list[SpecIssue]:
    """By line, then column; issues without a position keep their order, last. Stable."""
    inf = float("inf")

    def pos(i: SpecIssue) -> tuple[float, float]:
        return (inf, inf) if i.line is None else (i.line, i.column or 0)

    return sorted(issues, key=pos)


def locate_issues(doc: Any, issues: Sequence[SpecIssue], file: str) -> list[SpecIssue]:
    """Attach file, line and column to issues whose paths point into ``doc``, sorted by position."""
    out: list[SpecIssue] = []
    for i in issues:
        segs = path_segments(i.path)
        # A missing key is reported at its parent object; an unknown key at the key itself.
        at = (
            doc.locate(segs[:-1])
            if i.code == "required"
            else doc.locate(segs, "key" if i.code == "unknown_key" else "value")
        )
        out.append(replace(i, file=file, line=at.line, column=at.column) if at is not None else replace(i, file=file))
    return sort_by_position(out)


def parse_case_file(text: str, file: str) -> list[LoadedCase]:
    """Parse and validate one case file's text. Raises ``CaseLoadError`` with positioned issues."""
    doc = load_yaml(text, file=file)
    value: Any = doc.value

    def positioned(issues: Sequence[SpecIssue]) -> list[SpecIssue]:
        return locate_issues(doc, issues, file)

    issues = case_file_issues(value)
    if issues:
        raise CaseLoadError(positioned(issues), code="evals.case_invalid", subject=file)

    # ``{ file }`` references become the file's invariants; issues and warnings from policy files keep their own file
    # and position, the rest point into this case file.
    resolved = ResolveResult()
    base_dir = os.path.dirname(file)

    def own(xs: Sequence[SpecIssue]) -> list[SpecIssue]:
        return [*positioned([i for i in xs if i.file is None]), *[i for i in xs if i.file is not None]]

    def resolve(c: Mapping[str, Any], at: str) -> tuple[dict[str, Any], list[SpecIssue]]:
        before = len(resolved.warnings)
        out = dict(c)
        if "expect" in c:
            out["expect"] = resolve_expect_invariants(c["expect"], at, base_dir, resolved)
        return out, resolved.warnings[before:]

    if is_plain_object(value) and isinstance(value.get("cases"), list):
        defaults, default_warnings = resolve(value.get("defaults") or {}, "defaults.expect")
        cases = [resolve(c, f"cases[{i}].expect") for i, c in enumerate(value["cases"])]
        if resolved.issues:
            raise CaseLoadError(own(resolved.issues), code="evals.case_invalid", subject=file)
        seen: dict[str, int] = {}
        dup: list[SpecIssue] = []
        merged: list[Case] = []
        for i, (c, _) in enumerate(cases):
            cid = c["id"]
            if cid in seen:
                dup.append(
                    SpecIssue(
                        path=f"cases[{i}].id",
                        code="duplicate_id",
                        message=f'duplicate case id "{cid}" (also cases[{seen[cid]}])',
                    )
                )
            else:
                seen[cid] = i
            m = apply_defaults(c, defaults if "defaults" in value else None)
            # Suite invariants union with the case's: the same name with different rules is ambiguous.
            if "invariants" in (c.get("expect") or {}) and "invariants" in (m.get("expect") or {}):
                dup.extend(duplicate_names(m["expect"]["invariants"], f"cases[{i}].expect.invariants"))
            merged.append(m)
        if dup:
            raise CaseLoadError(positioned(dup), code="evals.case_invalid", subject=file)
        return [
            LoadedCase(m, file, index, tuple(own([*(default_warnings if index == 0 else []), *cases[index][1]])))
            for index, m in enumerate(merged)
        ]
    single, warnings = resolve(value, "expect")
    if resolved.issues:
        raise CaseLoadError(own(resolved.issues), code="evals.case_invalid", subject=file)
    if "id" not in single:
        single["id"] = file_stem(file)
    return [LoadedCase(single, file, 0, tuple(own(warnings)))]


def check_unique_ids(loaded: Sequence[LoadedCase]) -> None:
    """Ids must be unique across every file in one invocation."""
    seen: dict[str, str] = {}
    issues: list[SpecIssue] = []
    for item in loaded:
        cid = item.case["id"]
        if cid in seen:
            issues.append(
                SpecIssue(
                    path="id",
                    code="duplicate_id",
                    message=f'duplicate case id "{cid}" (also in {seen[cid]})',
                    file=item.file,
                )
            )
        else:
            seen[cid] = item.file
    if issues:
        raise CaseLoadError(issues, code="evals.case_invalid", subject="cases")
