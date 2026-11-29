"""A local replay proxy for agent stacks that call providers from a child process.

The Claude Agent SDK spawns a CLI; point it at the proxy with ``proxy.env`` and every request it makes is served by
the session. The server runs on a background thread, so it works under any event loop or none.

It is not an open relay. Every request must name the proxy by a loopback Host (``127.0.0.1:<port>`` or
``localhost:<port>``, so a DNS-rebinding page is refused) and start with the proxy's random path token (part of
``url`` and ``env``, so another local process cannot use it). An upstream must be a provider host the session records
(the default list, ``hosts``, ``upstream``) or an allow-listed host (``allow_hosts``, forwarded live and never
stored); anything else is refused with 403.

Upstream routing, after the token, first match wins:

1. ``x-viewport-upstream: <base URL>`` request header.
2. A ``/__upstream/<host[:port]>/...`` path prefix (scheme from ``upstream_scheme``, default https).
3. ``upstream`` (default ``https://api.anthropic.com``).
"""

from __future__ import annotations

import asyncio
import hmac
import json
import re
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import TYPE_CHECKING, Literal

import httpx

from ._types import WireRequest, WireResponse
from .errors import ReplayMissError
from .normalize import url_port
from .session import serve_wire

if TYPE_CHECKING:
    from types import TracebackType

    from .session import ReplaySession

UPSTREAM_HEADER = "x-viewport-upstream"
_ROUTE_PREFIX = "/__upstream/"
_HOP_BY_HOP = frozenset(
    {
        "host",
        "connection",
        "keep-alive",
        "proxy-connection",
        "transfer-encoding",
        "upgrade",
        "content-length",
        "accept-encoding",
        UPSTREAM_HEADER,
    }
)


def resolve_upstream(
    raw_path: str, header_base: str | None, *, upstream: str, upstream_scheme: Literal["https", "http"]
) -> httpx.URL:
    """The real upstream URL for a proxied request path."""
    if header_base:
        return _join_base(header_base, raw_path)
    if raw_path.startswith(_ROUTE_PREFIX):
        rest = raw_path[len(_ROUTE_PREFIX) :]
        m = re.search(r"[/?]", rest)
        host = rest if m is None else rest[: m.start()]
        tail = "/" if m is None else rest[m.start() :]
        if tail.startswith("?"):
            tail = "/" + tail
        return httpx.URL(f"{upstream_scheme}://{host}{tail}")
    return _join_base(upstream, raw_path)


_TOKEN_SEGMENT = re.compile(r"^/([^/?]*)(.*)$", re.DOTALL)


def authorize(raw_path: str, host: str | None, port: int, token: str) -> str | None:
    """The request path with the proxy's token removed, or ``None`` when the request is not authorized.

    Authorized means a loopback Host naming the proxy's port and the token as the first path segment.
    """
    if (host or "").lower() not in (f"127.0.0.1:{port}", f"localhost:{port}"):
        return None
    m = _TOKEN_SEGMENT.match(raw_path)
    if m is None or not hmac.compare_digest(m.group(1).encode(), token.encode()):
        return None
    rest = m.group(2)
    return "/" + rest if rest == "" or rest.startswith("?") else rest


def _join_base(base: str, raw_path: str) -> httpx.URL:
    b = httpx.URL(base)
    prefix = b.raw_path.decode("ascii").split("?", 1)[0].rstrip("/")
    tail = raw_path if raw_path.startswith("/") else "/" + raw_path
    port = f":{b.port}" if b.port is not None else ""
    return httpx.URL(f"{b.scheme}://{b.host}{port}{prefix}{tail}")


class ReplayProxy:
    """A started (or startable) proxy. Use ``with``/``async with``, or ``start()`` and ``close()``."""

    def __init__(
        self,
        session: ReplaySession,
        *,
        upstream: str = "https://api.anthropic.com",
        upstream_scheme: Literal["https", "http"] = "https",
    ) -> None:
        self.session = session
        self._upstream = upstream
        self._scheme: Literal["https", "http"] = upstream_scheme
        self._token = secrets.token_hex(32)
        # The configured upstream is the child's provider (its own base URL): recorded like a wrap()ed client's.
        session.add_host(upstream)
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._client: httpx.Client | None = None

    @property
    def url(self) -> str:
        """``http://127.0.0.1:<port>/<token>``: the base URL to hand a child. Requests without the token are refused."""
        if self._server is None:
            raise RuntimeError("ReplayProxy is not started")
        return f"http://127.0.0.1:{self._server.server_address[1]}/{self._token}"

    @property
    def env(self) -> dict[str, str]:
        """Environment for the child process: ``ANTHROPIC_BASE_URL`` and ``OPENAI_BASE_URL``."""
        return {
            "ANTHROPIC_BASE_URL": f"{self.url}/__upstream/api.anthropic.com",
            "OPENAI_BASE_URL": f"{self.url}/__upstream/api.openai.com/v1",
        }

    def start(self) -> ReplayProxy:
        if self._server is not None:
            return self
        # Upstream calls run on server threads, where no replay scope is active: they reach the network.
        client = httpx.Client(timeout=httpx.Timeout(600.0, connect=30.0))
        self._client = client
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:
                return

            def _serve(self) -> None:
                proxy._serve(self, client)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _serve

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.session.allow_own_port(server.server_address[1])
        server.daemon_threads = True
        self._server = server
        self._thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.05},
            name="viewport-replay-proxy",
            daemon=True,
        )
        self._thread.start()
        return self

    def close(self) -> None:
        server, self._server = self._server, None
        if server is not None:
            server.shutdown()
            server.server_close()
        if self._thread is not None:
            self._thread.join()
            self._thread = None
        if self._client is not None:
            self._client.close()
            self._client = None

    def __enter__(self) -> ReplayProxy:
        return self.start()

    def __exit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        self.close()

    async def __aenter__(self) -> ReplayProxy:
        return self.start()

    async def __aexit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, tb: TracebackType | None
    ) -> None:
        await asyncio.to_thread(self.close)

    # -- request handling (server threads) ---------------------------------------------------------------------

    def _serve(self, h: BaseHTTPRequestHandler, client: httpx.Client) -> None:
        server = self._server
        own_port = server.server_address[1] if server is not None else -1
        path = authorize(h.path, h.headers.get("host"), own_port, self._token)
        if path is None:
            _read_body(h)
            _refuse(h, 403, "evals.replay_proxy_forbidden", "replay proxy: missing token or non-loopback Host")
            return
        try:
            url = resolve_upstream(
                path, h.headers.get(UPSTREAM_HEADER), upstream=self._upstream, upstream_scheme=self._scheme
            )
        except Exception:
            _read_body(h)
            _refuse(h, 400, "evals.replay_proxy_bad_upstream", "replay proxy: the upstream is not a valid URL")
            return
        egress = self.session.proxy_egress(url.host, url_port(url))
        if egress == "block":
            _read_body(h)
            _refuse(
                h,
                403,
                "evals.replay_proxy_forbidden_upstream",
                f"replay proxy: {url.netloc.decode('ascii')} is neither a provider host nor allow-listed;"
                " add it to hosts or allow_hosts",
            )
            return
        body = _read_body(h)
        forward = [(k, v) for k, v in h.headers.items() if k.lower() not in _HOP_BY_HOP]

        def upstream(w: WireRequest) -> WireResponse:
            from .transport import outside_replay  # noqa: PLC0415 - transport imports this module's siblings

            with outside_replay():  # recording upstream is the harness's own traffic, even beside a strict scope
                r = client.request(w.method, w.url, headers=forward, content=w.body)
            return WireResponse(r.status_code, {k.lower(): v for k, v in r.headers.items()}, r.content)

        try:
            request = WireRequest(h.command, url, body)
            # An allow-listed host is relayed live and never stored: only provider traffic belongs in a fixture.
            served = self.session.handle(request, upstream) if egress == "serve" else serve_wire(upstream(request))
        except Exception as error:
            miss = isinstance(error, ReplayMissError)
            payload = json.dumps(
                {
                    "type": "error",
                    "error": {"type": "recording_miss" if miss else "upstream_error", "message": str(error)},
                }
            ).encode("utf-8")
            h.send_response(400 if miss else 502)
            h.send_header("content-type", "application/json")
            h.send_header("x-should-retry", "false")
            h.send_header("x-viewport-error", ReplayMissError.code if miss else "evals.replay_proxy_upstream")
            h.send_header("content-length", str(len(payload)))
            h.end_headers()
            h.wfile.write(payload)
            return
        h.send_response(served.status)
        for name, value in served.headers.items():
            h.send_header(name, value)
        h.send_header("transfer-encoding", "chunked")
        h.end_headers()
        for chunk in served.chunks:
            if chunk:
                h.wfile.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                h.wfile.flush()
        h.wfile.write(b"0\r\n\r\n")
        h.wfile.flush()


def _refuse(h: BaseHTTPRequestHandler, status: int, code: str, message: str) -> None:
    payload = json.dumps({"type": "error", "error": {"type": "forbidden", "message": message}}).encode("utf-8")
    h.send_response(status)
    h.send_header("content-type", "application/json")
    h.send_header("x-should-retry", "false")
    h.send_header("x-viewport-error", code)
    h.send_header("content-length", str(len(payload)))
    h.end_headers()
    h.wfile.write(payload)


def _read_body(h: BaseHTTPRequestHandler) -> bytes | None:
    if h.headers.get("transfer-encoding", "").lower() == "chunked":
        parts: list[bytes] = []
        while True:
            size = int(h.rfile.readline().split(b";", 1)[0].strip() or b"0", 16)
            if size == 0:
                while h.rfile.readline() not in (b"\r\n", b"\n", b""):
                    pass  # trailers
                break
            parts.append(h.rfile.read(size))
            h.rfile.readline()
        data = b"".join(parts)
    else:
        length = int(h.headers.get("content-length") or 0)
        data = h.rfile.read(length) if length > 0 else b""
    return data or None


def start_replay_proxy(
    session: ReplaySession,
    *,
    upstream: str = "https://api.anthropic.com",
    upstream_scheme: Literal["https", "http"] = "https",
) -> ReplayProxy:
    """A proxy on 127.0.0.1 with an ephemeral port, served by ``session``.

    ``async with start_replay_proxy(session) as proxy:`` (or plain ``with``) starts it and closes it on exit;
    pass ``proxy.env`` to the child process.
    """
    return ReplayProxy(session, upstream=upstream, upstream_scheme=upstream_scheme)
