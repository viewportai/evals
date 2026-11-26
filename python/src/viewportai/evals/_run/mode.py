"""Which mode a run uses.

Under CI the default is strict replay, and a mode committed to the config file cannot quietly turn that into a run
that calls models: it needs ``ci_override = True`` (``ciOverride`` in TypeScript) next to it. A ``--mode`` flag or
``VIEWPORT_EVALS_MODE`` is an explicit choice and wins. Every way CI ends up calling models prints one warning. The
TypeScript twin is ``ts/src/run/mode.ts``; spec/conformance/replay/mode.yaml pins both.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .._config import Mode

_LIVE_MODES = frozenset({"auto", "record", "live"})
"""Modes that may call a model provider."""


@dataclass(frozen=True, slots=True)
class ResolvedMode:
    mode: Mode
    warning: str | None = None
    """One line for stderr when CI runs a mode that calls models, or ignores the config's mode."""


def resolve_mode(
    *,
    ci: bool,
    flag: Mode | None = None,
    env: Mode | None = None,
    config: Mode | None = None,
    ci_override: bool = False,
) -> ResolvedMode:
    chosen: tuple[Mode, str] | None
    if flag is not None:
        chosen = (flag, "--mode")
    elif env is not None:
        chosen = (env, "VIEWPORT_EVALS_MODE")
    elif config is not None and (not ci or ci_override or config not in _LIVE_MODES):
        chosen = (config, "the config file with ciOverride")
    else:
        chosen = None
    if chosen is not None:
        mode, source = chosen
        if not ci or mode not in _LIVE_MODES:
            return ResolvedMode(mode)
        return ResolvedMode(
            mode,
            f'warning: CI is set and mode is "{mode}" (from {source}): '
            "model calls can reach the network and cost money.",
        )
    if config is not None:
        return ResolvedMode(
            "replay",
            f'warning: CI is set, so this run uses replay; the config file\'s mode "{config}" is ignored. '
            "To run it in CI, set ciOverride (Python: ci_override) to true next to it, pass --mode, "
            "or set VIEWPORT_EVALS_MODE.",
        )
    return ResolvedMode("replay" if ci else "auto")
