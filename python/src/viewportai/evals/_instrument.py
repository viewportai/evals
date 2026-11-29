"""Framework auto-instrumentation (DESIGN 9). ``instrument("auto")`` installs every adapter whose framework is
importable and whose hook is additive and global-safe. Each auto adapter module (``viewportai.evals.<slug>``)
exposes ``auto_instrument() -> None`` (idempotent); a missing framework is skipped silently."""

from __future__ import annotations

import importlib
import importlib.util
import logging
import threading
from collections.abc import Generator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Literal

AUTO_INSTRUMENT: tuple[str, ...] = ("langgraph", "openai_agents")
"""Adapters that install themselves when their framework is present."""

InstrumentOption = Literal["auto", "none"] | bool | Sequence[str]

_done: dict[str, bool] = {}
_lock = threading.Lock()


_FRAMEWORKS: dict[str, str] = {"langgraph": "langchain_core", "openai_agents": "agents"}
"""The package whose presence means the user runs that framework."""

_log = logging.getLogger("viewportai.evals")


def _install(slug: str) -> bool:
    module = slug.replace("-", "_")
    framework = _FRAMEWORKS.get(module)
    if framework is not None and importlib.util.find_spec(framework) is None:
        return False  # the framework is not installed: nothing to capture, nothing to say
    try:
        mod = importlib.import_module(f"viewportai.evals.{module}")
        hook = getattr(mod, "auto_instrument", None)
        if not callable(hook):
            return False
        hook()
    except Exception as err:
        # The framework is there but its adapter did not install, so this run would capture nothing.
        _log.warning(
            "viewport-evals: %s is installed but its capture adapter failed to install (%s: %s); "
            "this run will not capture %s events",
            framework or module,
            type(err).__name__,
            err,
            module,
        )
        return False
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


_scope: ContextVar[frozenset[str] | None] = ContextVar("viewportai_evals_instrument_scope", default=None)
"""The adapters the current trace or case asked for. ``None`` outside any scope: an installed adapter captures."""


@contextmanager
def instrument_scope(active: Sequence[str]) -> Generator[None]:
    """Capture only through ``active`` adapters in this scope. Installed hooks are process-wide; this keeps
    ``instrument=False`` (or a slug list) true per trace and per case, concurrent ones included."""
    token = _scope.set(frozenset(s.replace("-", "_") for s in active))
    try:
        yield
    finally:
        _scope.reset(token)


def capturing(slug: str) -> bool:
    """Whether an installed adapter's ambient hook should capture here."""
    active = _scope.get()
    return active is None or slug in active


def reset_instrumentation() -> None:
    """Forget what was installed (tests)."""
    with _lock:
        _done.clear()
