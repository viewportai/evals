"""World paths: core's JSONPath subset with a leading ``$``, formatted one canonical way so both languages print the
same string for the same location: ``.name`` for identifiers, ``['odd key']`` otherwise (single quotes, RFC 9535
normalized-path escapes), ``[0]`` for indexes, ``.*`` for a wildcard in a pattern. Mirrors ``ts/src/world/paths.ts``.
"""

from __future__ import annotations

import re
from enum import Enum
from typing import TYPE_CHECKING, Final, TypeAlias

from viewportai.core import SpecError, parse_path

if TYPE_CHECKING:
    from collections.abc import Sequence


class _Wildcard(Enum):
    WILDCARD = "*"

    def __repr__(self) -> str:
        return "WILDCARD"


WILDCARD: Final = _Wildcard.WILDCARD

Segment: TypeAlias = str | int
"""A concrete step into a JSON value: an object key or an array index."""
PatternSegment: TypeAlias = str | int | _Wildcard
"""A pattern step: a segment, or ``WILDCARD`` for any key or index."""

_IDENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_ESCAPES: Final = {"\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def _quote_name(s: str) -> str:
    out: list[str] = []
    for c in s:
        if c == "'":
            out.append("\\'")
        elif c == "\\":
            out.append("\\\\")
        elif c in _ESCAPES:
            out.append(_ESCAPES[c])
        elif c < " ":
            out.append(f"\\u{ord(c):04x}")
        else:
            out.append(c)
    return "'" + "".join(out) + "'"


def format_world_path(segments: Sequence[PatternSegment]) -> str:
    """``["refunds", "R-1001"]`` -> ``$.refunds['R-1001']``."""
    out = "$"
    for s in segments:
        if s is WILDCARD:
            out += ".*"
        elif isinstance(s, int):
            out += f"[{s}]"
        else:
            out += f".{s}" if _IDENT.fullmatch(s) else f"[{_quote_name(s)}]"
    return out


def parse_world_path(text: str, *, concrete: bool) -> list[PatternSegment] | str:
    """Parse an authored path, or return why it is invalid. ``concrete`` refuses wildcards (for ``changed``). Negative
    indexes are always refused: a path names a location in the end state, not a position counted from the end."""
    try:
        selectors = parse_path(text)
    except SpecError as err:
        return err.issues[0].message if err.issues else "invalid path"
    segments: list[PatternSegment] = []
    for s in selectors:
        name = getattr(s, "name", None)
        index = getattr(s, "index", None)
        if isinstance(name, str):
            segments.append(name)
        elif isinstance(index, int):
            if index < 0:
                return "negative indexes are not allowed here"
            segments.append(index)
        else:
            if concrete:
                return "wildcards are not allowed here; list concrete paths"
            segments.append(WILDCARD)
    return segments


def segments_of(text: str) -> list[Segment]:
    """Parse a path this module formatted (or a validated authored one). Raises ``ValueError`` on anything else."""
    r = parse_world_path(text, concrete=True)
    if isinstance(r, str):
        raise ValueError(f"invalid world path {text!r}: {r}")
    return [s for s in r if not isinstance(s, _Wildcard)]


def segment_key(segments: Sequence[Segment]) -> tuple[tuple[int, int | str], ...]:
    """Sort key for structural order: indexes numerically and before names, names by code point, parents first."""
    return tuple((0, s) if isinstance(s, int) else (1, s) for s in segments)


def is_under(path: Sequence[Segment], pattern: Sequence[PatternSegment]) -> bool:
    """True when ``path`` is ``pattern`` or lies under it (a wildcard matches any one key or index)."""
    if len(path) < len(pattern):
        return False
    return all(p is WILDCARD or (p == path[i] and type(p) is type(path[i])) for i, p in enumerate(pattern))


def overlaps(path: Sequence[Segment], pattern: Sequence[PatternSegment]) -> bool:
    """True when one is at or under the other: a change at either location changes what the other names."""
    return all(p is WILDCARD or (p == s and type(p) is type(s)) for s, p in zip(path, pattern, strict=False))
