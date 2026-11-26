"""httpx and httpx2 interception, scoped by a ``ContextVar`` so concurrent tests replay independently.

``install()`` wraps ``HTTPTransport.handle_request`` and ``AsyncHTTPTransport.handle_async_request`` of both
``httpx`` and ``httpx2`` (the anthropic and openai SDKs moved to httpx2) once per process. Every client built on
the default transports is covered, including the ones the openai and anthropic SDKs create for themselves. With
no active session the wrappers are a single ``ContextVar.get()`` and a call through.

Scope: the active session lives in a ``ContextVar``. It follows ``await`` and is copied into tasks created inside
the scope (``asyncio.create_task``, ``asyncio.gather``, ``asyncio.to_thread``), but NOT into threads you start
yourself (``threading.Thread``, a ``ThreadPoolExecutor``): run those with ``contextvars.copy_context().run``.

Recorded calls are served through httpx and httpx2 only. Strict replay (``replay`` mode) also guards the socket
layer under every other client: ``requests``, ``urllib3``, ``aiohttp`` (including anthropic's optional aiohttp
backend), ``boto3``/``botocore`` and raw sockets, including asyncio's Windows proactor, which connects through
``ConnectEx`` instead of ``socket.connect``. A connection from any of them that is not in
``replay.allow_hosts`` fails with ``ReplayBlockedError`` and is counted on the session, so the case errors with
``evals.replay_blocked`` instead of quietly going live. Those clients are not recorded: record their model calls
through an httpx-based client. Custom httpx transports such as ``MockTransport`` never reach the network and are
left alone.
"""

from __future__ import annotations

import contextlib
import contextvars
import http
import os
import socket
import subprocess
import sys
import threading
from collections import OrderedDict
from typing import TYPE_CHECKING, Any

import httpx

from ..clock import hold_if_simulated
from ._types import ServedResponse, WireRequest, WireResponse
from .normalize import blackhole_env, url_port
from .session import decide_egress, refuse

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Generator, Iterator
    from types import TracebackType

    from .session import ReplaySession

_current: contextvars.ContextVar[ReplaySession | None] = contextvars.ContextVar("viewport_replay_session", default=None)

_bypass: contextvars.ContextVar[bool] = contextvars.ContextVar("viewport_replay_bypass", default=False)

_strict_lock = threading.Lock()
_strict_scopes: dict[ReplaySession, int] = {}
"""Strict sessions with an open scope, with their open-scope counts."""

_install_lock = threading.Lock()
_originals: dict[str, tuple[Any, Any]] = {}
_socket_originals: dict[str, Any] = {}

# The socket layer sees resolved addresses. The most recent hostname looked up for each address lets
# `replay.allow_hosts` name hosts, and lets a blocked connection name the host the caller asked for.
_names: OrderedDict[str, str] = OrderedDict()
_NAMES_MAX = 4096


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


def active_strict_sessions() -> list[ReplaySession]:
    """Strict sessions whose scope is open anywhere in the process."""
    with _strict_lock:
        return list(_strict_scopes)


def governing_sessions() -> list[ReplaySession]:
    """The strict sessions a connection from the current context answers to.

    The context's own session when it has one (and it is strict, or closed), otherwise every strict session open in
    the process: a thread you started, a pool worker, a callback with no context. Empty means nothing is blocked.
    """
    if _bypass.get():
        return []
    session = _current.get()
    if session is not None:
        return [session] if session.strict or session.closed else []
    return active_strict_sessions()


@contextlib.contextmanager
def outside_replay() -> Generator[None]:
    """Run the block as the harness's own traffic (judges): never blocked, never served. Not for agent code."""
    token = _bypass.set(True)
    session_token = _current.set(None)
    try:
        yield
    finally:
        _current.reset(session_token)
        _bypass.reset(token)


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
        governing = governing_sessions()
        if session is None and not governing:
            return original_sync(self, request)
        url = _url(request.url)
        # A session-less context checks here too: a pooled keep-alive connection never reaches the socket guard.
        own = [session] if session is not None else governing
        egress = decide_egress(own, url.host, url_port(url), own=session is not None)
        if egress == "allow":
            return original_sync(self, request)
        if egress == "block" or session is None:
            raise refuse(own, url.host, url_port(url), mod.__name__)
        wire = WireRequest(request.method, url, request.read() or None)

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
        governing = governing_sessions()
        if session is None and not governing:
            return await original_async(self, request)
        url = _url(request.url)
        # A session-less context checks here too: a pooled keep-alive connection never reaches the socket guard.
        own = [session] if session is not None else governing
        egress = decide_egress(own, url.host, url_port(url), own=session is not None)
        if egress == "allow":
            return await original_async(self, request)
        if egress == "block" or session is None:
            raise refuse(own, url.host, url_port(url), mod.__name__)
        wire = WireRequest(request.method, url, (await request.aread()) or None)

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


def _remember(host: object, infos: list[Any]) -> None:
    if not isinstance(host, str) or not host:
        return
    name = host.lower()
    for info in infos:
        addr = info[4][0] if len(info) > 4 and info[4] else None
        if isinstance(addr, str):
            _names[addr] = name  # the latest lookup wins, an address literal included
            _names.move_to_end(addr)
    while len(_names) > _NAMES_MAX:
        _names.popitem(last=False)


def _target(sock: socket.socket, address: object) -> tuple[str, int] | None:
    """``(host, port)`` of an IP connect, or ``None`` for a Unix socket or an address we cannot read."""
    if sock.family not in (socket.AF_INET, socket.AF_INET6) or not isinstance(address, tuple):
        return None
    parts: tuple[Any, ...] = address  # pyright: ignore[reportUnknownVariableType]
    if len(parts) < 2 or not isinstance(parts[0], str) or not isinstance(parts[1], int):
        return None
    return parts[0], parts[1]


def _guard(sock: socket.socket, address: object) -> None:
    """Raise ``ReplayBlockedError`` when strict replay must refuse this connect."""
    governing = governing_sessions()
    if not governing:
        return
    target = _target(sock, address)
    if target is None:
        return
    host, port = target
    name = _names.get(host)
    session = _current.get()

    def allowed(h: str) -> bool:
        # At this layer even a provider host is refused: nothing above served it, so replay cannot.
        if session is not None:
            return session.egress(h, port) == "allow"
        return decide_egress(governing, h, port, own=False) == "allow"

    if allowed(host) or (name is not None and allowed(name)):
        return
    raise refuse(governing, name or host, port, "socket")


def _patch_popen() -> Any:
    """While strict replay governs the caller, child processes start with a blackhole proxy environment.

    ``HTTP_PROXY``, ``HTTPS_PROXY`` and ``ALL_PROXY`` (both cases) point at a closed loopback port and ``NO_PROXY``
    lists ``allow_hosts``. Every ``subprocess`` and ``asyncio`` subprocess API goes through ``Popen``. That stops
    clients that honor proxy variables (curl, requests, most HTTP libraries); a child that ignores them or opens raw
    sockets is not covered, nor are ``os.system`` and the ``os.exec*`` / ``os.spawn*`` family.
    """
    original = subprocess.Popen.__init__

    def init(self: subprocess.Popen[Any], *args: Any, **kwargs: Any) -> None:
        governing = governing_sessions()
        if governing:
            allow = list(dict.fromkeys(h for s in governing for h in s.allow_hosts))
            if any(s.has_own_proxy for s in governing):
                allow.append("127.0.0.1")  # the child must reach the scope's replay proxy (Claude Agent SDK)
            positional = len(args) > 10  # env is Popen's 11th positional parameter
            env = args[10] if positional else kwargs.get("env")
            merged = {**(os.environ if env is None else env), **blackhole_env(allow)}
            if positional:
                args = (*args[:10], merged, *args[11:])
            else:
                kwargs["env"] = merged
        original(self, *args, **kwargs)

    subprocess.Popen.__init__ = init  # type: ignore[method-assign]
    return original


def _patch_socket() -> dict[str, Any]:
    connect, connect_ex, getaddrinfo = socket.socket.connect, socket.socket.connect_ex, socket.getaddrinfo

    def guarded_connect(self: socket.socket, address: Any, /) -> None:
        _guard(self, address)
        return connect(self, address)

    def guarded_connect_ex(self: socket.socket, address: Any, /) -> int:
        _guard(self, address)
        return connect_ex(self, address)

    def remembering_getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
        infos = getaddrinfo(host, *args, **kwargs)
        _remember(host.decode("idna") if isinstance(host, bytes) else host, infos)
        return infos

    socket.socket.connect = guarded_connect  # type: ignore[method-assign, assignment]
    socket.socket.connect_ex = guarded_connect_ex  # type: ignore[method-assign, assignment]
    socket.getaddrinfo = remembering_getaddrinfo
    return {"connect": connect, "connect_ex": connect_ex, "getaddrinfo": getaddrinfo}


def _patch_proactor(proactor: type[Any]) -> Any:
    """Guard ``IocpProactor.connect``: asyncio on Windows connects with ``ConnectEx``, never ``socket.connect``."""
    original = proactor.connect

    def guarded(self: Any, conn: socket.socket, address: Any) -> Any:
        _guard(conn, address)
        return original(self, conn, address)

    proactor.connect = guarded
    return original


def _windows_proactor() -> type[Any] | None:
    if sys.platform != "win32":
        return None
    from asyncio import windows_events  # noqa: PLC0415 - Windows only

    return windows_events.IocpProactor


def install() -> None:
    """Patch httpx, httpx2 and the socket guard. Idempotent and thread-safe. ``replay_scope`` calls it."""
    with _install_lock:
        for mod in http_modules():
            if mod.__name__ not in _originals:
                _originals[mod.__name__] = _patch(mod)
        if not _socket_originals:
            _socket_originals.update(_patch_socket())
            _socket_originals["popen"] = _patch_popen()
            proactor = _windows_proactor()
            if proactor is not None:
                _socket_originals["proactor_connect"] = _patch_proactor(proactor)


def uninstall() -> None:
    """Restore the original transport methods and socket functions."""
    with _install_lock:
        for mod in http_modules():
            saved = _originals.pop(mod.__name__, None)
            if saved is not None:
                mod.HTTPTransport.handle_request, mod.AsyncHTTPTransport.handle_async_request = saved
        if _socket_originals:
            socket.socket.connect = _socket_originals["connect"]  # type: ignore[method-assign]
            socket.socket.connect_ex = _socket_originals["connect_ex"]  # type: ignore[method-assign]
            socket.getaddrinfo = _socket_originals["getaddrinfo"]
            subprocess.Popen.__init__ = _socket_originals["popen"]  # type: ignore[method-assign]
            proactor = _windows_proactor()
            if proactor is not None and "proactor_connect" in _socket_originals:
                proactor.connect = _socket_originals["proactor_connect"]
            _socket_originals.clear()


def is_installed() -> bool:
    return bool(_originals)


def register_client_host(url: object) -> None:
    """Register the host of a client's base URL with the active session, so its calls record and replay."""
    session = _current.get()
    if session is not None and url is not None:
        session.add_host(str(url))  # an httpx.URL, an httpx2.URL or a string


class replay_scope:
    """Serve every httpx provider request inside the block from ``session``.

    Works as ``with`` and ``async with``, and across ``await``. Scopes nest; the innermost wins.
    """

    def __init__(self, session: ReplaySession) -> None:
        self.session = session
        self._tokens: list[contextvars.Token[ReplaySession | None]] = []

    def __enter__(self) -> ReplaySession:
        install()
        self.session.open()
        if self.session.strict:
            with _strict_lock:
                _strict_scopes[self.session] = _strict_scopes.get(self.session, 0) + 1
        self._tokens.append(_current.set(self.session))
        return self.session

    def __exit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        _current.reset(self._tokens.pop())
        self.session.release()
        with _strict_lock:
            n = _strict_scopes.get(self.session)
            if n is not None:
                if n <= 1:
                    del _strict_scopes[self.session]
                else:
                    _strict_scopes[self.session] = n - 1

    async def __aenter__(self) -> ReplaySession:
        return self.__enter__()

    async def __aexit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        self.__exit__(exc_type, exc, tb)
