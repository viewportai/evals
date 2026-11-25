"""Viewport Evals errors. All subclass core's ``ViewportError``; codes (``evals.<reason>``) are stable API."""

from __future__ import annotations

from viewportai.core import SpecError, ViewportError


class ViewportEvalsError(ViewportError):
    """Base class of every Evals error."""


class FixtureError(ViewportEvalsError):
    """A fixture is missing, stale or unreadable."""


class ConfigError(ViewportEvalsError):
    """The agent or a registered name could not be resolved from config."""


class CaseLoadError(SpecError):
    """A case file is invalid. ``issues`` carry file, line and column."""


class InvariantLoadError(SpecError):
    """An invariants document is invalid. ``issues`` carry file, line and column."""


__all__ = ["CaseLoadError", "ConfigError", "FixtureError", "InvariantLoadError", "ViewportEvalsError"]
