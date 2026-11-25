"""A small structural JSON diff for replay miss messages: ``messages[3].content: "x" -> "y"``."""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .key import JsonValue, stable_json

DIFF_VALUE_MAX = 60
"""Longest rendered value in a diff line, in code points."""

_MISSING_TEXT = "(missing)"
_COUNT_CAP = 10_000
_IDENT = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")


class _Missing:
    """Marks a key or index present on one side only."""


MISSING = _Missing()

Segment = str | int


@dataclass(slots=True)
class JsonDiff:
    count: int = 0
    """Number of differing leaves (capped at 10,000)."""
    lines: list[str] = field(default_factory=list[str])
    """The first ``limit`` differences as ``path: recorded -> live``."""


def format_path(segments: list[Segment]) -> str:
    if not segments:
        return "body"
    out = ""
    for s in segments:
        if isinstance(s, int):
            out += f"[{s}]"
        elif _IDENT.fullmatch(s):
            out += s if out == "" else f".{s}"
        else:
            out += f"[{stable_json(s)}]"
    return out


def format_diff_value(v: JsonValue | _Missing) -> str:
    if isinstance(v, _Missing):
        return _MISSING_TEXT
    s = stable_json(v)
    return s if len(s) <= DIFF_VALUE_MAX else s[: DIFF_VALUE_MAX - 3] + "..."


def diff_json(recorded: JsonValue | _Missing, live: JsonValue | _Missing, limit: int = 5) -> JsonDiff:
    """Compare a recorded body with a live one."""
    result = JsonDiff()

    def report(path: list[Segment], a: JsonValue | _Missing, b: JsonValue | _Missing) -> None:
        result.count += 1
        if len(result.lines) < limit:
            result.lines.append(f"{format_path(path)}: {format_diff_value(a)} -> {format_diff_value(b)}")

    def walk(path: list[Segment], a: JsonValue | _Missing, b: JsonValue | _Missing) -> None:
        if result.count >= _COUNT_CAP:
            return
        if isinstance(a, dict) and isinstance(b, dict):
            for k in sorted(set(a) | set(b)):
                walk([*path, k], a.get(k, MISSING), b.get(k, MISSING))
            return
        if isinstance(a, list) and isinstance(b, list):
            for i in range(max(len(a), len(b))):
                walk([*path, i], a[i] if i < len(a) else MISSING, b[i] if i < len(b) else MISSING)
            return
        if isinstance(a, _Missing) or isinstance(b, _Missing) or stable_json(a) != stable_json(b):
            report(path, a, b)

    walk([], recorded, live)
    return result
