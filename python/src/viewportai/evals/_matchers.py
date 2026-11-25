"""Matcher helpers. Each returns plain matcher data (``lte(100)`` is ``{"lte": 100}``), so a helper, the same dict
written inline and the YAML are one document. Same names as TypeScript; ``not_``, ``is_`` avoid Python keywords."""

from __future__ import annotations

from typing import Any, Literal

JsonType = Literal["string", "number", "integer", "boolean", "object", "array", "null"]
Matcher = Any


def equals(value: object) -> dict[str, Any]:
    return {"equals": value}


def lt(n: float) -> dict[str, Any]:
    return {"lt": n}


def lte(n: float) -> dict[str, Any]:
    return {"lte": n}


def gt(n: float) -> dict[str, Any]:
    return {"gt": n}


def gte(n: float) -> dict[str, Any]:
    return {"gte": n}


def contains(m: Matcher) -> dict[str, Any]:
    """Substring of a string, or some element of an array matching ``m``."""
    return {"contains": m}


def not_contains(m: Matcher) -> dict[str, Any]:
    return {"not_contains": m}


def icontains(s: str) -> dict[str, Any]:
    """Case-insensitive substring (core's pinned case folding)."""
    return {"icontains": s}


def starts_with(s: str) -> dict[str, Any]:
    return {"starts_with": s}


def ends_with(s: str) -> dict[str, Any]:
    return {"ends_with": s}


def regex(pattern: str, flags: str | None = None) -> dict[str, Any]:
    """RE2 search (unanchored). Flags: ``i``, ``m``, ``s``."""
    return {"regex": pattern} if flags is None else {"regex": {"pattern": pattern, "flags": flags}}


def len_(range: int | dict[str, int]) -> dict[str, Any]:
    """Length in code points, items or keys: a number (exactly) or ``{"min": .., "max": ..}``."""
    return {"len": range}


def is_(type_: JsonType) -> dict[str, Any]:
    """JSON type: ``is_("integer")``."""
    return {"is": type_}


def exists(present: bool = True) -> dict[str, Any]:
    return {"exists": present}


def jsonpath(path: str, m: Matcher) -> dict[str, Any]:
    """Every node ``path`` selects matches ``m``: ``jsonpath("$.status", "issued")``."""
    return {"jsonpath": {path: m}}


def json_schema(schema: dict[str, Any]) -> dict[str, Any]:
    return {"json_schema": schema}


def any_of(*ms: Matcher) -> dict[str, Any]:
    return {"any_of": list(ms)}


def all_of(*ms: Matcher) -> dict[str, Any]:
    return {"all_of": list(ms)}


def not_(m: Matcher) -> dict[str, Any]:
    return {"not": m}


def fields(**f: Matcher) -> dict[str, Any]:
    """An explicit partial field pattern, for fields named like operators (``type``, ``len``)."""
    return {"fields": f}


def judge(rubric: str, *, threshold: float | None = None, judge: str | None = None, **options: Any) -> dict[str, Any]:
    """Graded by a judge: ``judge("Apologizes and gives a refund id")``."""
    spec: dict[str, Any] = {"rubric": rubric}
    if threshold is not None:
        spec["threshold"] = threshold
    if judge is not None:
        spec["judge"] = judge
    if options:
        spec["options"] = options
    return {"judge": spec}
