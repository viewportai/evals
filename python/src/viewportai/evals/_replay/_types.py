"""Exchange types: exactly the ``test/fixture/v1`` ``runs[].exchanges[]`` shape, as plain dicts."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Literal, NotRequired, TypedDict

if TYPE_CHECKING:
    import httpx

    from .key import JsonValue

ReplayMode = Literal["record", "replay", "auto", "passthrough"]
"""How a session treats model traffic.

- ``replay``: serve recorded responses; an unmatched request raises ``ReplayMissError``.
- ``auto``: serve recorded responses; call the provider and record when nothing matches.
- ``record``: call the provider for every request and record it, ignoring existing exchanges.
- ``passthrough``: call the provider; record nothing.
"""


class SseEvent(TypedDict):
    """One server-sent event of a streamed response."""

    event: NotRequired[str]
    data: NotRequired[str]


class ExchangeRequest(TypedDict):
    body: NotRequired[JsonValue]
    """Normalized, redacted request body: JSON, a string for non-JSON, or absent when empty."""


class ExchangeResponse(TypedDict):
    status: int
    headers: NotRequired[dict[str, str]]
    """Only ``content-type`` is ever stored."""
    body: NotRequired[JsonValue]
    """The body: JSON when it parses and every number prints back unchanged, else the raw text, else (with
    ``encoding: "base64"``) the base64 of the raw bytes. Absent for streamed or empty responses."""
    encoding: NotRequired[Literal["base64"]]
    """``base64`` when ``body`` holds the base64 of a binary body (not UTF-8, or a non-text content type)."""
    events: NotRequired[list[SseEvent]]
    """Server-sent events, for ``text/event-stream`` responses."""


class Exchange(TypedDict):
    """One recorded model call."""

    key: str
    """``sha256:<hex>`` of the canonical match key."""
    method: str
    host: str
    path: str
    """Path plus query string, with credential query parameters redacted."""
    request: ExchangeRequest
    response: ExchangeResponse


@dataclass(frozen=True, slots=True)
class ReplayBlocked:
    """A connection strict replay refused: it would have reached the network without a recording."""

    host: str
    port: int
    transport: str
    """The layer that saw it: ``httpx``, ``httpx2`` or ``socket``."""
    message: str


@dataclass(frozen=True, slots=True)
class ReplayMiss:
    """A request whose recording could not be found in ``replay`` mode."""

    key: str
    method: str
    host: str
    path: str
    message: str


@dataclass(frozen=True, slots=True)
class WireRequest:
    """Transport-neutral request handed to a session by an interceptor."""

    method: str
    url: httpx.URL
    body: bytes | None


@dataclass(frozen=True, slots=True)
class WireResponse:
    """Transport-neutral, fully buffered upstream response. Header names are lowercase."""

    status: int
    headers: dict[str, str]
    body: bytes


@dataclass(frozen=True, slots=True)
class ServedResponse:
    """What an interceptor sends back: one chunk per SSE event, or one chunk for the whole body."""

    status: int
    headers: dict[str, str]
    chunks: list[bytes] = field(default_factory=list[bytes])
    replayed: bool = False
    """True when the response came from a recording rather than the provider."""


Upstream = Callable[[WireRequest], WireResponse]
AsyncUpstream = Callable[[WireRequest], Awaitable[WireResponse]]
Redactor = Callable[[Exchange], Exchange]
