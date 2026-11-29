"""Renders human messages from the shared catalog (spec/messages/v1.yaml), byte-identical to TypeScript."""

from __future__ import annotations

import re
from decimal import ROUND_HALF_UP, Decimal
from typing import TYPE_CHECKING, Any

from viewportai.core import MatchFailure, format_number

from ._generated import MESSAGES, NOUNS
from ._util import join_path

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

_SLOT = re.compile(r"\{(\w+)\}")
_TEN_DECIMALS = Decimal(1).scaleb(-10)


def msg(code: str, slots: Mapping[str, str | int | float] | None = None) -> str:
    """Fill a catalog template. Numbers print with core's ECMAScript formatter."""
    template: str = MESSAGES[code]
    given = slots or {}

    def fill(m: re.Match[str]) -> str:
        key = m.group(1)
        if key not in given:
            raise KeyError(f'message {code}: missing slot "{key}"')
        v = given[key]
        return v if isinstance(v, str) else format_number(v)

    return _SLOT.sub(fill, template)


def noun(stream: str) -> str:
    n: str = NOUNS[stream]
    return n


def names(xs: Sequence[str]) -> str:
    return ", ".join(xs) if xs else "(none)"


def sequence(xs: Sequence[str]) -> str:
    return " > ".join(xs) if xs else "(none)"


def usd(x: float) -> str:
    """``$0.004123``, ``$0.0000004``: rounded half up to 10 decimals (ECMAScript ``toFixed(10)``, the precision costs
    are kept at), trailing zeros trimmed, never in exponent form, so a tiny budget or cost does not print as ``$0``.
    ``-0`` prints ``$0``."""
    fixed = format(Decimal(x).quantize(_TEN_DECIMALS, rounding=ROUND_HALF_UP), "f")
    if "." in fixed:
        fixed = fixed.rstrip("0").rstrip(".")
    return "$0" if fixed == "-0" else f"${fixed}"


def failures(at: str, fs: Sequence[MatchFailure]) -> str:
    return "; ".join(f"{join_path(at, f.path) or 'value'}: {f.message}" for f in fs)


def error_text(e: Mapping[str, Any]) -> str:
    return f"{e['type']}: {e['message']}"
