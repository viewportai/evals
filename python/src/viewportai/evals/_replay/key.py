"""TEMPORARY: replace with core's stableJson once @viewportai/core is importable.

Stable JSON and the replay match key. The TypeScript twin (``ts/src/replay/key.ts``) must produce byte-identical
output for the same value; shared vectors in both test suites pin that.

Stable JSON: object keys sorted by Unicode code point, no whitespace, strings escaped as ``JSON.stringify`` does
(lone surrogates as ``\\udxxx``), numbers printed per ECMAScript ``Number::toString`` (non-finite prints ``null``).
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Mapping, Sequence
from typing import TypeAlias

JsonValue: TypeAlias = "bool | int | float | str | list[JsonValue] | dict[str, JsonValue] | None"

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def format_number(value: float) -> str:
    """ECMAScript ``Number::toString``: ``1e-7``, ``1e+21``, ``1.0`` prints ``1``, ``-0`` prints ``0``.

    Integers are first rounded to the nearest double, exactly as ``JSON.parse`` does in JavaScript.
    """
    try:
        x = float(value)
    except OverflowError:
        return "null"
    if not math.isfinite(x):
        return "null"
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    # repr gives the shortest digit string that round-trips, the same digits ECMAScript picks.
    mantissa, _, exp = repr(abs(x)).partition("e")
    int_part, _, frac_part = mantissa.partition(".")
    digits = int_part + frac_part
    n = len(int_part) + (int(exp) if exp else 0)
    stripped = digits.lstrip("0")
    n -= len(digits) - len(stripped)
    digits = stripped.rstrip("0")
    k = len(digits)
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = f"{digits[:n]}.{digits[n:]}"
    elif -6 < n <= 0:
        out = "0." + "0" * -n + digits
    else:
        e = n - 1
        suffix = f"e{'+' if e >= 0 else '-'}{abs(e)}"
        out = digits + suffix if k == 1 else f"{digits[0]}.{digits[1:]}{suffix}"
    return sign + out


def quote(s: str) -> str:
    """A JSON string literal escaped exactly as ``JSON.stringify`` escapes it."""
    text = json.dumps(s, ensure_ascii=False)
    return _LONE_SURROGATE.sub(lambda m: f"\\u{ord(m.group()):04x}", text)


def to_json_text(value: object) -> str:
    """Compact JSON in the value's own key order, always encodable as UTF-8 (lone surrogates escaped)."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return _LONE_SURROGATE.sub(lambda m: f"\\u{ord(m.group()):04x}", text)


def stable_json(value: object) -> str:
    """Compact, deterministic JSON. Tuples serialize as arrays."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return format_number(value)
    if isinstance(value, str):
        return quote(value)
    if isinstance(value, Mapping):
        items: list[str] = []
        for k in sorted(value):  # pyright: ignore[reportUnknownVariableType, reportUnknownArgumentType]
            if not isinstance(k, str):
                raise TypeError(f"stable_json: object keys must be strings, got {type(k).__name__}")  # pyright: ignore[reportUnknownArgumentType]
            items.append(f"{quote(k)}:{stable_json(value[k])}")  # pyright: ignore[reportUnknownArgumentType]
        return "{" + ",".join(items) + "}"
    if isinstance(value, Sequence) and not isinstance(value, bytes | bytearray):
        return "[" + ",".join(stable_json(v) for v in value) + "]"  # pyright: ignore[reportUnknownVariableType, reportUnknownArgumentType]
    raise TypeError(f"stable_json: cannot serialize a {type(value).__name__}")


def match_key(*, method: str, host: str, path: str, body: JsonValue) -> str:
    """``sha256:<hex>`` of the stable JSON of ``{ body, host, method, path }``."""
    canonical = stable_json({"method": method, "host": host, "path": path, "body": body})
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
