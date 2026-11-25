"""Helpers shared by the fake packs. Mirrors ``ts/src/worlds/util.ts`` line for line."""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, Any, TypeVar

from viewportai.core import fold_case

from .._world import WorldError

if TYPE_CHECKING:
    from collections.abc import Mapping

T = TypeVar("T")


def next_id(prefix: str, taken: Mapping[str, object]) -> str:
    """``C-3``: the first ``<prefix><n>`` not taken, counting from the number of existing ids plus one."""
    n = len(taken) + 1
    while f"{prefix}{n}" in taken:
        n += 1
    return f"{prefix}{n}"


def sorted_by_id(items: Mapping[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Values of an id-keyed map, sorted by id (code point order, the same in both languages)."""
    return sorted(items.values(), key=lambda v: v["id"])


def need(items: Mapping[str, T], key: str, kind: str) -> T:
    """The entry with this id, or a ``not_found`` WorldError naming the kind."""
    if key not in items:
        raise WorldError("not_found", f"no {kind} {key}")
    return items[key]


def contains_folded(haystack: object, needle: str) -> bool:
    """Case-insensitive substring test with core's Unicode case folding."""
    return isinstance(haystack, str) and fold_case(needle) in fold_case(haystack)


def same_folded(a: str, b: str) -> bool:
    """Equal under core's Unicode case folding."""
    return fold_case(a) == fold_case(b)


def quote(s: str) -> str:
    """``"text"``, as JSON.stringify prints it."""
    return json.dumps(s, ensure_ascii=False)


_EMAIL = re.compile(r"[^@ \t\r\n]+@[^@ \t\r\n]+\.[^@ \t\r\n]+")


def check_email(value: str, field: str) -> str:
    """A plausible email address, or an ``invalid_argument`` WorldError."""
    if not _EMAIL.fullmatch(value):
        raise WorldError("invalid_argument", f"{field} is not an email address: {quote(value)}")
    return value


def unique(xs: list[T]) -> list[T]:
    """First occurrences in order, like ``[...new Set(xs)]``."""
    return list(dict.fromkeys(xs))
