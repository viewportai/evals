"""Shared text for every reporter. Byte-identical to ts/src/report/format.ts."""

from __future__ import annotations

import math
import re
import sys
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from .._messages import sequence, usd

if TYPE_CHECKING:
    from collections.abc import Mapping

    from .._run.runner import Report, Verdict

LABELS = {"pass": "PASS", "fail": "FAIL", "error": "ERROR", "skip": "SKIP", "xfail": "XFAIL", "xpass": "XPASS"}


class Writer(Protocol):
    def write(self, s: str, /) -> object: ...


def to_fixed(x: float, digits: int) -> str:
    """ECMAScript ``Number.prototype.toFixed``: exact value, ties away from zero (for non-negative input)."""
    return str(Decimal(x).quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP))


def _plural(n: int, one: str, many: str | None = None) -> str:
    return f"{n} {one if n == 1 else many or one + 's'}"


def stats_line(s: Mapping[str, Any]) -> str:
    cost = "unpriced" if s["cost_usd"] is None else usd(s["cost_usd"])
    return (
        f"tools: {sequence(s['tools'])} | {_plural(s['model_calls'], 'model call')} | "
        f"{_plural(s['tokens'], 'token')} | {cost}"
    )


def seconds(ms: float) -> str:
    return f"{to_fixed(ms / 1000, 2)}s"


def millis(ms: float | None) -> str:
    return f"{math.floor((ms or 0) + 0.5)}ms"


_COUNT_WORDS = (
    ("pass", "passed", "passed"),
    ("fail", "failed", "failed"),
    ("error", "error", "errors"),
    ("skip", "skipped", "skipped"),
    ("xfail", "xfailed", "xfailed"),
    ("xpass", "xpassed", "xpassed"),
)


def counts_text(counts: Mapping[str, int]) -> str:
    parts = [f"{counts[k]} {one if counts[k] == 1 else many}" for k, one, many in _COUNT_WORDS if counts.get(k, 0) > 0]
    return ", ".join(parts) if parts else "no cases"


def runs_text(v: Verdict) -> str:
    if v["total"] > 1 and v["status"] not in ("skip", "error"):
        return f"{v['passes']}/{v['total']} passed (need {v['required']})"
    return ""


def recorded_text(r: Report) -> str | None:
    """``recorded 2 runs: ...``, then ``replay blocked 1 live connection`` when strict replay refused any."""
    parts: list[str] = []
    n: int = r["recorded"]
    if n > 0:
        parts.append(f"recorded {_plural(n, 'run')}: this called real models and spent tokens")
    blocked: int = r.get("blocked", 0)
    if blocked > 0:
        parts.append(f"replay blocked {_plural(blocked, 'live connection')}")
    return "; ".join(parts) if parts else None


def failed_runs(v: Verdict, limit: float = 3) -> list[tuple[int, dict[str, Any], list[dict[str, Any]]]]:
    """``(1-based index, run, failed assertions)`` for failed runs, at most ``limit``."""
    out = [
        (i + 1, r, [a for a in r["assertions"] if not a["passed"]]) for i, r in enumerate(v["runs"]) if not r["passed"]
    ]
    return out if math.isinf(limit) else out[: int(limit)]


def headline(v: Verdict) -> str:
    if v.get("error"):
        return f"{v['error']['code']}: {v['error']['message']}"
    if v["status"] == "xpass":
        return "passed, but marked xfail" + (f": {v['reason']}" if v.get("reason") else "")
    first = failed_runs(v, 1)
    if first and first[0][2]:
        a = first[0][2][0]
        return f"{a['name']}: {a['message']}"
    reason: str = v.get("reason") or ""
    return reason


def strip_trajectories(v: Verdict) -> Verdict:
    return {**v, "runs": [{k: x for k, x in r.items() if k != "trajectory"} for r in v["runs"]]}


def emit_text(text: str, *, out: Writer | None, path: str | None) -> None:
    if path is not None:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8", newline="\n")
    else:
        (out or sys.stdout).write(text)


_NEWLINE = re.compile(r"\r\n|\r|\n")
_TICKS = re.compile(r"`+")


def md_code(s: str, *, cell: bool = False) -> str:
    """Untrusted text as one Markdown code span.

    Newlines become spaces, and the fence is one backtick longer than the longest backtick run inside (padded with a
    space when the text starts or ends with a backtick, or with a space at both ends), so the span cannot end early.
    GitHub renders nothing inside a code span: no HTML, no autolinked URL or ``www.``, no ``@user`` or ``@org/team``
    mention, no ``#123`` issue reference. In a table cell pass ``cell=True``, which escapes ``|`` (GitHub reads
    ``\\|`` as a pipe inside a span too). Empty text gives "". TypeScript's ``mdCode`` is byte-identical.
    """
    text = _NEWLINE.sub(" ", s)
    if cell:
        text = text.replace("|", "\\|")
    if not text:
        return ""
    fence = "`" * (max((len(m) for m in _TICKS.findall(text)), default=0) + 1)
    both_spaces = text.startswith(" ") and text.endswith(" ") and text.strip(" ") != ""
    pad = " " if text.startswith("`") or text.endswith("`") or both_spaces else ""
    return f"{fence}{pad}{text}{pad}{fence}"
