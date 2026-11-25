"""Small shared helpers. Mirrors ``ts/src/util.ts`` exactly, so issue texts and suggestions match TypeScript."""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Iterable, Mapping
from typing import Any, TypeGuard

from viewportai.core import SpecIssue, json_type


def is_plain_object(v: object) -> TypeGuard[Mapping[str, Any]]:
    return isinstance(v, Mapping)


def is_int(v: object) -> bool:
    """A JSON integer: an int, or a float with no fraction. Booleans are never numbers."""
    if isinstance(v, bool):
        return False
    return isinstance(v, int) or (isinstance(v, float) and v.is_integer())


def is_num(v: object) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def join_path(prefix: str, rel: str) -> str:
    if prefix == "":
        return rel
    if rel == "":
        return prefix
    return f"{prefix}{rel}" if rel.startswith("[") else f"{prefix}.{rel}"


def _distance(a: str, b: str) -> int:
    x, y = list(a), list(b)
    prev = list(range(len(y) + 1))
    prev2: list[int] = []
    for i in range(1, len(x) + 1):
        cur = [i]
        for j in range(1, len(y) + 1):
            v = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (0 if x[i - 1] == y[j - 1] else 1))
            if i > 1 and j > 1 and x[i - 1] == y[j - 2] and x[i - 2] == y[j - 1]:
                v = min(v, prev2[j - 2] + 1)
            cur.append(v)
        prev2, prev = prev, cur
    return prev[len(y)]


def _ceil_half(n: int) -> int:
    return -(-n // 2)


def did_you_mean(key: str, candidates: Iterable[str]) -> str | None:
    """The closest candidate within distance ``min(2, ceil(len/2) - 1)``; ties go to the first by code point."""
    best: str | None = None
    best_d = 1 << 30
    limit = min(2, _ceil_half(len(key)) - 1)
    for c in sorted(candidates):
        d = _distance(key, c)
        if d <= limit and d < best_d:
            best, best_d = c, d
    return best


def _type_name(v: object) -> str:
    return json_type(v)


def range_issues(value: object, path: Callable[[str | None], str]) -> list[SpecIssue]:
    """Issues for an authored Range (a non-negative integer, or ``{min?, max?}``)."""

    def bound(v: object, at: str) -> list[SpecIssue]:
        if not is_int(v):
            return [SpecIssue(path=at, code="type", message=f"expected integer, got {_type_name(v)}")]
        if v < 0:  # type: ignore[operator]
            return [SpecIssue(path=at, code="minimum", message="expected >= 0")]
        return []

    if is_num(value):
        return bound(value, path(None))
    if not is_plain_object(value):
        return [SpecIssue(path=path(None), code="type", message=f"expected integer or object, got {_type_name(value)}")]
    out: list[SpecIssue] = []
    if len(value) == 0:
        out.append(SpecIssue(path=path(None), code="min_properties", message="expected at least 1 key"))
    for k in value:
        if k in ("min", "max"):
            out.extend(bound(value[k], path(k)))
        else:
            out.append(
                SpecIssue(
                    path=path(k),
                    code="unknown_key",
                    message="unknown key",
                    suggestion=did_you_mean(k, ["min", "max"]),
                )
            )
    lo, hi = value.get("min"), value.get("max")
    if not out and is_num(lo) and is_num(hi) and lo > hi:  # type: ignore[operator]
        out.append(SpecIssue(path=path(None), code="range_order", message="min must be <= max"))
    return out


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()
