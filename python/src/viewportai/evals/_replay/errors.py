"""Replay errors.

TODO: subclass core's ViewportError once viewport-core exposes it.
"""

from __future__ import annotations


class ReplayMissError(Exception):
    """A request in ``replay`` mode had no recorded response. The message carries a diff against the closest one."""

    code = "evals.recording_miss"

    def __init__(
        self, message: str, *, key: str, method: str, host: str, path: str, diff: tuple[str, ...] = ()
    ) -> None:
        super().__init__(message)
        self.message = message
        self.key = key
        self.method = method
        self.host = host
        self.path = path
        self.diff = diff
        """Up to five ``path: recorded -> live`` lines; empty when there is nothing to compare against."""


class ReplayUnusedError(Exception):
    """``assert_consumed()`` found recorded exchanges the run never requested."""

    code = "evals.recording_unused"

    def __init__(self, message: str, *, unused: int) -> None:
        super().__init__(message)
        self.message = message
        self.unused = unused
