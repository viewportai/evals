"""httpx interception, scoped by a ``ContextVar`` so concurrent tests replay independently.

``install()`` wraps ``httpx.HTTPTransport.handle_request`` and ``httpx.AsyncHTTPTransport.handle_async_request``
once per process. Every ``httpx.Client`` and ``httpx.AsyncClient`` built on the default transports is covered,
including the ones the openai and anthropic SDKs create for themselves. With no active session the wrappers are a
single ``ContextVar.get()`` and a call through.

Scope: the active session lives in a ``ContextVar``. It follows ``await`` and is copied into tasks created inside
the scope (``asyncio.create_task``, ``asyncio.gather``, ``asyncio.to_thread``), but NOT into threads you start
yourself (``threading.Thread``, a ``ThreadPoolExecutor``): run those with ``contextvars.copy_context().run``.

Only httpx is intercepted. ``requests``, ``aiohttp`` (including anthropic's optional aiohttp backend) and custom
httpx transports such as ``MockTransport`` bypass replay.
"""

from __future__ import annotations

import contextvars
import http
import threading
from typing import TYPE_CHECKING, Any

import httpx

from ._types import ServedResponse, WireRequest, WireResponse

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Iterator
    from types import TracebackType

    from .session import ReplaySession

_current: contextvars.ContextVar[ReplaySession | None] = contextvars.ContextVar("viewport_replay_session", default=None)

_install_lock = threading.Lock()
_originals: tuple[Any, Any] | None = None


def current_session() -> ReplaySession | None:
    """The session active in the current context, if any."""
    return _current.get()


class _ChunkStream(httpx.SyncByteStream, httpx.AsyncByteStream):
    """Yields the served chunks one at a time, so streaming consumers see each SSE event arrive separately."""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks

    def __iter__(self) -> Iterator[bytes]:
        yield from self._chunks

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self._chunks:
            yield chunk


def _to_httpx(served: ServedResponse, request: httpx.Request) -> httpx.Response:
    try:
        phrase = http.HTTPStatus(served.status).phrase
    except ValueError:
        phrase = ""
    return httpx.Response(
        status_code=served.status,
        headers=served.headers,
        stream=_ChunkStream(served.chunks),
        request=request,
        extensions={"http_version": b"HTTP/1.1", "reason_phrase": phrase.encode("ascii")},
    )


def _wire_response(response: httpx.Response, body: bytes) -> WireResponse:
    # `Headers.items()` joins repeated headers with ", ".
    return WireResponse(response.status_code, {k.lower(): v for k, v in response.headers.items()}, body)


def install() -> None:
    """Patch the httpx default transports. Idempotent and thread-safe. ``replay_scope`` calls it for you."""
    global _originals  # noqa: PLW0603 - one process-wide install of the transport patch
    with _install_lock:
        if _originals is not None:
            return
        original_sync = httpx.HTTPTransport.handle_request
        original_async = httpx.AsyncHTTPTransport.handle_async_request

        def handle_request(self: httpx.HTTPTransport, request: httpx.Request) -> httpx.Response:
            session = _current.get()
            if session is None or not session.matches(request.url):
                return original_sync(self, request)
            wire = WireRequest(request.method, request.url, request.read() or None)

            def upstream(_wire: WireRequest) -> WireResponse:
                response = original_sync(self, request)
                try:
                    return _wire_response(response, response.read())  # read() decodes content-encoding
                finally:
                    response.close()

            return _to_httpx(session.handle(wire, upstream), request)

        async def handle_async_request(self: httpx.AsyncHTTPTransport, request: httpx.Request) -> httpx.Response:
            session = _current.get()
            if session is None or not session.matches(request.url):
                return await original_async(self, request)
            wire = WireRequest(request.method, request.url, (await request.aread()) or None)

            async def upstream(_wire: WireRequest) -> WireResponse:
                response = await original_async(self, request)
                try:
                    return _wire_response(response, await response.aread())
                finally:
                    await response.aclose()

            return _to_httpx(await session.ahandle(wire, upstream), request)

        httpx.HTTPTransport.handle_request = handle_request  # type: ignore[method-assign]
        httpx.AsyncHTTPTransport.handle_async_request = handle_async_request  # type: ignore[method-assign]
        _originals = (original_sync, original_async)


def uninstall() -> None:
    """Restore the original httpx transport methods."""
    global _originals  # noqa: PLW0603 - one process-wide install of the transport patch
    with _install_lock:
        if _originals is None:
            return
        httpx.HTTPTransport.handle_request, httpx.AsyncHTTPTransport.handle_async_request = _originals  # type: ignore[method-assign]
        _originals = None


def is_installed() -> bool:
    return _originals is not None


class replay_scope:
    """Serve every httpx provider request inside the block from ``session``.

    Works as ``with`` and ``async with``, and across ``await``. Scopes nest; the innermost wins.
    """

    def __init__(self, session: ReplaySession) -> None:
        self.session = session
        self._tokens: list[contextvars.Token[ReplaySession | None]] = []

    def __enter__(self) -> ReplaySession:
        install()
        self._tokens.append(_current.set(self.session))
        return self.session

    def __exit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        _current.reset(self._tokens.pop())

    async def __aenter__(self) -> ReplaySession:
        return self.__enter__()

    async def __aexit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        self.__exit__(exc_type, exc, tb)
