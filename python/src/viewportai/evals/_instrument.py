"""Framework auto-instrumentation (DESIGN 9). ``instrument("auto")`` installs every adapter whose framework is
importable and whose hook is additive and global-safe. Each auto adapter module (``viewportai.evals.<slug>``)
exposes ``auto_instrument() -> None`` (idempotent); a missing framework is skipped silently."""

from __future__ import annotations

import importlib
import threading
from collections.abc import Sequence
from typing import Literal

AUTO_INSTRUMENT: tuple[str, ...] = ("langgraph", "openai_agents")
"""Adapters that install themselves when their framework is present."""

InstrumentOption = Literal["auto", "none"] | bool | Sequence[str]

_done: dict[str, bool] = {}
_lock = threading.Lock()


def _install(slug: str) -> bool:
    module = slug.replace("-", "_")
    try:
        mod = importlib.import_module(f"viewportai.evals.{module}")
        hook = getattr(mod, "auto_instrument", None)
        if not callable(hook):
            return False
        hook()
    except ImportError:
        return False  # the framework (or the adapter) is not installed
    return True


def instrument(option: InstrumentOption = "auto") -> list[str]:
    """Install adapters, each at most once per process. Returns the slugs that are active."""
    if option is False or option == "none":
        return []
    slugs: Sequence[str] = AUTO_INSTRUMENT if option is True or option == "auto" else option  # pyright: ignore[reportAssignmentType]
    active: list[str] = []
    with _lock:
        for slug in slugs:
            if slug not in _done:
                _done[slug] = _install(slug)
            if _done[slug]:
                active.append(slug)
    return active


def reset_instrumentation() -> None:
    """Forget what was installed (tests)."""
    with _lock:
        _done.clear()
