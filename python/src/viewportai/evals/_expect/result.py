"""One assertion's outcome: the wire shape of ``evals/verdict/v1`` assertions."""

from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any, TypeVar

if TYPE_CHECKING:
    from collections.abc import Mapping

_MISSING: Any = object()
V = TypeVar("V")

AssertionResult = dict[str, Any]
"""``{name, passed, message, expected?, actual?, score?}``. Names are stable API (``tools.exactly``)."""


def result(
    name: str,
    passed: bool,
    message: str,
    expected: object = _MISSING,
    actual: object = _MISSING,
    score: float | None = None,
) -> AssertionResult:
    r: AssertionResult = {"name": name, "passed": passed, "message": message}
    if expected is not _MISSING:
        r["expected"] = expected
    if actual is not _MISSING:
        r["actual"] = actual
    if score is not None:
        r["score"] = score
    return r


MISSING: Any = _MISSING
"""Pass for ``expected``/``actual`` to leave the key out (TypeScript's ``undefined``)."""


def round4(x: float) -> float:
    """Round half up to 4 decimals, identically in both languages."""
    return math.floor(x * 1e4 + 0.5) / 1e4


def sorted_entries(o: Mapping[str, V]) -> list[tuple[str, V]]:
    """Entries in code point order of their keys (Python string order is code point order)."""
    return sorted(o.items(), key=lambda kv: kv[0])
