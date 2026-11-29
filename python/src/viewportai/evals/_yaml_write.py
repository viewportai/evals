"""Writing YAML that core's loader (``viewportai.core.yaml``) reads back to the same value. Writing only: every read
goes through core. ``flow_value`` renders one value inline, byte-identical to ``flowValue`` in
ts/src/cli/yaml-write.ts (what ``--accept`` splices into a case file).

Strings are plain when core reads the plain text back as the same string, else quoted: single quotes when the string
holds ``"`` but no ``'`` and nothing to escape, double quotes otherwise. Numbers print like ECMAScript.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from typing import Final

from viewportai.core import MAX_SAFE_INTEGER, format_number

_NULL: Final = re.compile(r"~|null|Null|NULL|")
_BOOL: Final = re.compile(r"true|True|TRUE|false|False|FALSE")
_INT10: Final = re.compile(r"[-+]?[0-9]+")
_INT8: Final = re.compile(r"0o[0-7]+")
_INT16: Final = re.compile(r"0x[0-9a-fA-F]+")
_FLOAT: Final = re.compile(r"[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?")
_SPECIAL: Final = re.compile(r"[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)")
_RESOLVES: Final = (_NULL, _BOOL, _INT10, _INT8, _INT16, _FLOAT, _SPECIAL)
_INDICATORS: Final = " -?:,[]{}#&*!|>'\"%@`"
_FLOW_STOP: Final = re.compile(r"[,\[\]{}]")
_NAMED: Final = {'"': '\\"', "\\": "\\\\", "\n": "\\n", "\t": "\\t", "\r": "\\r", "\b": "\\b", "\f": "\\f"}


def _must_escape(cp: int) -> bool:
    """Characters core refuses raw (or reads differently), so they are written as escapes in double quotes."""
    return cp < 0x20 or 0x7F <= cp <= 0x9F or cp in (0x2028, 0x2029, 0xFEFF, 0xFFFE, 0xFFFF)


def _plain_ok(s: str, flow: bool) -> bool:
    if s == "" or any(_must_escape(ord(ch)) for ch in s):
        return False
    if s[0] in _INDICATORS:
        return False
    if s.endswith((" ", ":")) or ": " in s or " #" in s:
        return False
    if flow and _FLOW_STOP.search(s):
        return False
    if s.startswith(("---", "...")) or s == "<<":
        return False
    return not any(r.fullmatch(s) for r in _RESOLVES)


def yaml_string(s: str, flow: bool = False) -> str:
    """A string as a YAML scalar (``flow``: safe inside ``[ ]`` and ``{ }`` too)."""
    for ch in s:
        if 0xD800 <= ord(ch) <= 0xDFFF:
            raise ValueError(f"cannot write a lone surrogate (U+{ord(ch):04X}) as YAML")
    if _plain_ok(s, flow):
        return s
    if '"' in s and "'" not in s and not any(_must_escape(ord(ch)) for ch in s):
        return f"'{s}'"
    return _quoted(s)


def double_quoted(s: str) -> str:
    """A string as a double-quoted YAML scalar, always (safe in block and flow context alike)."""
    for ch in s:
        if 0xD800 <= ord(ch) <= 0xDFFF:
            raise ValueError(f"cannot write a lone surrogate (U+{ord(ch):04X}) as YAML")
    return _quoted(s)


def comment_text(s: str) -> str:
    """Untrusted text for a ``# ...`` comment: every character core treats as a line break or refuses raw (control
    characters, NEL, U+2028, U+2029, BOM) is written as a ``\\xHH`` or ``\\uHHHH`` escape, so the comment stays one
    line and cannot add keys to the document. TypeScript's ``commentText`` gives the same text."""
    out: list[str] = []
    for ch in s:
        cp = ord(ch)
        if _must_escape(cp) or 0xD800 <= cp <= 0xDFFF:
            out.append(f"\\x{cp:02X}" if cp <= 0xFF else f"\\u{cp:04X}")
        else:
            out.append(ch)
    return "".join(out)


def _quoted(s: str) -> str:
    out = ['"']
    for ch in s:
        named = _NAMED.get(ch)
        cp = ord(ch)
        if named is not None:
            out.append(named)
        elif _must_escape(cp):
            out.append(f"\\x{cp:02X}" if cp <= 0xFF else f"\\u{cp:04X}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _scalar(v: bool | int | float | None) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float) and not math.isfinite(v):
        raise ValueError(f"cannot write {v} as YAML (not JSON)")
    if float(v).is_integer() and abs(v) > MAX_SAFE_INTEGER:
        raise ValueError(f"cannot write {format_number(v)} as YAML: core reads integers only within +/-(2^53 - 1)")
    return format_number(v)


def flow_value(v: object) -> str:
    """One value inline: a scalar, ``[ a, b ]`` or ``{ k: v }`` (empty: ``[]``, ``{}``)."""
    if v is None or isinstance(v, bool | int | float):
        return _scalar(v)
    if isinstance(v, str):
        return yaml_string(v, flow=True)
    if isinstance(v, Mapping):
        items: list[tuple[object, object]] = list(v.items())  # pyright: ignore[reportUnknownArgumentType, reportUnknownMemberType]
        if not items:
            return "{}"
        parts: list[str] = []
        for k, x in items:
            if not isinstance(k, str):
                raise TypeError("YAML keys must be strings")
            parts.append(f"{yaml_string(k, flow=True)}: {flow_value(x)}")
        return "{ " + ", ".join(parts) + " }"
    if isinstance(v, Sequence):
        seq: list[object] = list(v)  # pyright: ignore[reportUnknownArgumentType]
        return "[ " + ", ".join(flow_value(x) for x in seq) + " ]" if seq else "[]"
    raise TypeError(f"cannot write a {type(v).__name__} as YAML (not JSON)")
