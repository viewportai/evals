"""Renders human messages from the shared catalog (spec/messages/v1.yaml), byte-identical to TypeScript."""

from __future__ import annotations

import math
import re
from typing import TYPE_CHECKING, Any

from viewportai.core import MatchFailure, format_number

from ._generated import MESSAGES, NOUNS
from ._util import join_path

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

_SLOT = re.compile(r"\{(\w+)\}")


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
    """``$0.004123``: rounded half up to 6 decimals."""
    return f"${format_number(math.floor(x * 1e6 + 0.5) / 1e6)}"


def failures(at: str, fs: Sequence[MatchFailure]) -> str:
    return "; ".join(f"{join_path(at, f.path) or 'value'}: {f.message}" for f in fs)


def error_text(e: Mapping[str, Any]) -> str:
    return f"{e['type']}: {e['message']}"
