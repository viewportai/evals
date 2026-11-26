"""Redaction for anything that leaves the process: fixture trajectories, exporter payloads.

Exchanges are masked as they are recorded (session.py); this covers the rest with the same patterns. The TypeScript
twin is ``ts/src/replay/redact.ts``.
"""

from __future__ import annotations

import warnings
from typing import TYPE_CHECKING, Any, TypeVar, cast

from .errors import host_port
from .key import stable_json
from .normalize import mask_deep, mask_secrets

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from ._types import ReplayBlocked

T = TypeVar("T")

__all__ = [
    "blocked_targets",
    "mask_secrets",
    "mask_trajectory",
    "masked_paths",
    "masked_warning",
    "redact_payload",
    "warn_masked",
]


def redact_payload(value: T) -> T:
    """A masked deep copy of any JSON-like payload. The input is not mutated."""
    return mask_deep(value)


def mask_trajectory(
    trajectory: dict[str, Any], hook: Callable[[dict[str, Any]], dict[str, Any]] | None = None
) -> dict[str, Any]:
    """A trajectory as it may be stored: every string masked, then the user's ``redact_trajectory`` hook.

    Returns the input itself when neither changed anything, so ``stored is trajectory`` means masking was a no-op.
    """
    masked = mask_deep(trajectory)
    out = hook(masked) if hook is not None else masked
    return trajectory if stable_json(out) == stable_json(trajectory) else out


def masked_paths(raw: object, stored: object) -> list[str]:
    """Dotted paths (up to five, then a count) where ``stored`` differs from ``raw``."""
    out: list[str] = []

    def walk(a: object, b: object, path: str) -> None:
        if isinstance(a, str) or isinstance(b, str):
            if a != b:
                out.append(path or "(root)")
            return
        if isinstance(a, list | dict) and isinstance(b, list | dict):
            am: dict[str, object] = (
                {str(i): x for i, x in enumerate(cast("list[object]", a))}
                if isinstance(a, list)
                else cast("dict[str, object]", a)
            )
            bm: dict[str, object] = (
                {str(i): x for i, x in enumerate(cast("list[object]", b))}
                if isinstance(b, list)
                else cast("dict[str, object]", b)
            )
            for k in dict.fromkeys([*am, *bm]):
                key = f"[{k}]" if isinstance(a, list) else (f".{k}" if path else k)
                walk(am.get(k), bm.get(k), f"{path}{key}")
            return
        if stable_json(a) != stable_json(b):  # pyright: ignore[reportUnknownArgumentType]
            out.append(path or "(root)")

    walk(raw, stored, "")
    return [*out[:5], f"and {len(out) - 5} more"] if len(out) > 5 else out


def masked_warning(case_id: str, paths: Sequence[str]) -> str:
    """The warning when a failing record run was judged on values masking changed. Same text as the TS twin."""
    return (
        f"case {case_id}: masking changed {', '.join(paths)} in the stored trajectory, and the run failed. Assertions "
        "read the stored values, as replay will; if one checks a secret-shaped value, assert on something else or "
        "use a test key."
    )


_warned: set[str] = set()


def warn_masked(case_id: str, paths: Sequence[str]) -> None:
    """Emit ``masked_warning`` once per case and paths."""
    message = masked_warning(case_id, paths)
    if message in _warned:
        return
    _warned.add(message)
    warnings.warn(message, UserWarning, stacklevel=2)


def blocked_targets(blocked: Sequence[ReplayBlocked]) -> str:
    """``host:port (transport)`` for the first three distinct blocked targets, then a count of the rest."""
    seen = list(dict.fromkeys(f"{host_port(b.host, b.port)} ({b.transport})" for b in blocked))
    head = ", ".join(seen[:3])
    return f"{head}, and {len(seen) - 3} more" if len(seen) > 3 else head
