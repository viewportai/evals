"""httpx and httpx2 interception, scoped by a ``ContextVar`` so concurrent tests replay independently.

``install()`` wraps ``HTTPTransport.handle_request`` and ``AsyncHTTPTransport.handle_async_request`` of both
``httpx`` and ``httpx2`` (the anthropic and openai SDKs moved to httpx2) once per process. Every client built on
the default transports is covered, including the ones the openai and anthropic SDKs create for themselves. With
no active session the wrappers are a single ``ContextVar.get()`` and a call through.

Scope: the active session lives in a ``ContextVar``. It follows ``await`` and is copied into tasks created inside
the scope (``asyncio.create_task``, ``asyncio.gather``, ``asyncio.to_thread``), but NOT into threads you start
yourself (``threading.Thread``, a ``ThreadPoolExecutor``): run those with ``contextvars.copy_context().run``.

Only httpx and httpx2 are intercepted. ``requests``, ``aiohttp`` (including anthropic's optional aiohttp backend)
and custom
httpx transports such as ``MockTransport`` bypass replay.
"""

from __future__ import annotations

import contextvars
import http
import threading
from typing import TYPE_CHECKING, Any

import httpx

from ..clock import hold_if_simulated
from ._types import ServedResponse, WireRequest, WireResponse

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Iterator
    from types import TracebackType

    from .session import ReplaySession

_current: contextvars.ContextVar[ReplaySession | None] = contextvars.ContextVar("viewport_replay_session", default=None)

_install_lock = threading.Lock()
_originals: dict[str, tuple[Any, Any]] = {}


def http_modules() -> list[Any]:
    """The importable httpx flavors: ``httpx``, and ``httpx2`` (which the anthropic and openai SDKs use since their
    2.x and 3.x lines). Both are patched, so every client replays whichever it is built on."""
    mods: list[Any] = [httpx]
    try:
        import httpx2  # type: ignore[import-not-found, unused-ignore]  # noqa: PLC0415

        mods.append(httpx2)
    except ImportError:
        pass
    return mods


def current_session() -> ReplaySession | None:
    """The session active in the current context, if any."""
    return _current.get()


def _chunk_stream_class(mod: Any) -> Any:
    class _ChunkStream(mod.SyncByteStream, mod.AsyncByteStream):  # type: ignore[misc]
        """Yields the served chunks one at a time, so streaming consumers see each SSE event arrive separately."""

        def __init__(self, chunks: list[bytes]) -> None:
            self._chunks = chunks

        def __iter__(self) -> Iterator[bytes]:
            yield from self._chunks

        async def __aiter__(self) -> AsyncIterator[bytes]:
            for chunk in self._chunks:
                yield chunk

    return _ChunkStream


def _to_response(mod: Any, stream_cls: Any, served: ServedResponse, request: Any) -> Any:
    try:
        phrase = http.HTTPStatus(served.status).phrase
    except ValueError:
        phrase = ""
    return mod.Response(
        status_code=served.status,
        headers=served.headers,
        stream=stream_cls(served.chunks),
        request=request,
        extensions={"http_version": b"HTTP/1.1", "reason_phrase": phrase.encode("ascii")},
    )


def _wire_response(response: Any, body: bytes) -> WireResponse:
    # `Headers.items()` joins repeated headers with ", ".
    return WireResponse(response.status_code, {k.lower(): v for k, v in response.headers.items()}, body)


def _url(url: Any) -> httpx.URL:
    return url if isinstance(url, httpx.URL) else httpx.URL(str(url))


def _patch(mod: Any) -> tuple[Any, Any]:
    original_sync = mod.HTTPTransport.handle_request
    original_async = mod.AsyncHTTPTransport.handle_async_request
    stream_cls = _chunk_stream_class(mod)

    def handle_request(self: Any, request: Any) -> Any:
        session = _current.get()
        if session is None or not session.matches(_url(request.url)):
            return original_sync(self, request)
        wire = WireRequest(request.method, _url(request.url), request.read() or None)

        def upstream(_wire: WireRequest) -> WireResponse:
            with hold_if_simulated():  # real network time: a simulated clock must not jump meanwhile
                response = original_sync(self, request)
                try:
                    return _wire_response(response, response.read())  # read() decodes content-encoding
                finally:
                    response.close()

        return _to_response(mod, stream_cls, session.handle(wire, upstream), request)

    async def handle_async_request(self: Any, request: Any) -> Any:
        session = _current.get()
        if session is None or not session.matches(_url(request.url)):
            return await original_async(self, request)
        wire = WireRequest(request.method, _url(request.url), (await request.aread()) or None)

        async def upstream(_wire: WireRequest) -> WireResponse:
            with hold_if_simulated():  # real network time: a simulated clock must not jump meanwhile
                response = await original_async(self, request)
                try:
                    return _wire_response(response, await response.aread())
                finally:
                    await response.aclose()

        return _to_response(mod, stream_cls, await session.ahandle(wire, upstream), request)

    mod.HTTPTransport.handle_request = handle_request
    mod.AsyncHTTPTransport.handle_async_request = handle_async_request
    return original_sync, original_async


def install() -> None:
    """Patch the default transports of httpx and httpx2. Idempotent and thread-safe. ``replay_scope`` calls it."""
    with _install_lock:
        for mod in http_modules():
            if mod.__name__ not in _originals:
                _originals[mod.__name__] = _patch(mod)


def uninstall() -> None:
    """Restore the original transport methods."""
    with _install_lock:
        for mod in http_modules():
            saved = _originals.pop(mod.__name__, None)
            if saved is not None:
                mod.HTTPTransport.handle_request, mod.AsyncHTTPTransport.handle_async_request = saved


def is_installed() -> bool:
    return bool(_originals)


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
