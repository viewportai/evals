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


def host_port(host: str, port: int) -> str:
    """``host:port``, with an IPv6 host in brackets."""
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


def ended_message(host: str, port: int, transport: str) -> str:
    """The message for a connection made after its replay scope ended. The TypeScript twin renders the same text."""
    return (
        f"replay blocked a connection to {host_port(host, port)} ({transport}) made after its replay scope ended. "
        "Await the agent's work inside the scope; nothing outside it is recorded or served."
    )


def blocked_message(host: str, port: int, transport: str) -> str:
    """The message for a blocked connection. The TypeScript twin renders the same text."""
    return (
        f"replay blocked a live connection to {host_port(host, port)} ({transport}). "
        "Replay only serves recorded responses. "
        "If this is a model provider, add its host to replay.hosts and re-record; if it is your own service, add it "
        "to replay.allow_hosts or fake it."
    )


class ReplayBlockedError(Exception):
    """Strict replay refused a connection that has no recording.

    A host outside the provider list, or a transport replay cannot serve (``requests``, ``aiohttp``, ``boto3``).
    Raised in the caller and counted on the session, so a run fails even when the agent swallows the error.
    Deliberately not an ``OSError``: connection code that falls back to the next address or retries on ``OSError``
    stops at the first attempt instead of hiding it.
    """

    code = "evals.replay_blocked"

    def __init__(self, host: str, port: int, transport: str, after_scope: bool = False) -> None:
        self.message = ended_message(host, port, transport) if after_scope else blocked_message(host, port, transport)
        self.after_scope = after_scope
        """True when the scope had already ended (a thread or stray task outlived it)."""
        super().__init__(self.message)
        self.host = host
        self.port = port
        self.transport = transport

    def __str__(self) -> str:
        return self.message
