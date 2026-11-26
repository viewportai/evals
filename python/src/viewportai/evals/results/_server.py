"""The static server behind ``viewport-evals ui`` (DESIGN 20.7, 20.10), on stdlib ``http.server``. Same routes and
serving rules as ``ts/src/report/results/server.ts``:

- Binds 127.0.0.1 only and checks the Host header (``127.0.0.1:<port>`` or ``localhost:<port>``), so a DNS
  rebinding page cannot read results.
- Under ``/results/``: only the layout's ``*.json`` / ``*.jsonl`` names (never HTML or script, never a dotfile, the
  lock or a temp file), ``application/json`` or ``application/x-ndjson``, ``X-Content-Type-Options: nosniff``, a
  sandboxing CSP, ``Cache-Control: no-store``, single-range ``Range`` requests for live trajectory tails.
- Every file is opened by its real path and refused when that is outside the served directory (no symlinks out).
- GET and HEAD only. Errors are JSON, never the stdlib's HTML error page.
"""

from __future__ import annotations

import html
import json
import os
import re
import socket
import socketserver
import threading
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, ClassVar, Literal, cast
from urllib.parse import quote, unquote

from .._paths import is_within, same_path
from ._documents import as_doc
from ._indexes import read_runs_index
from ._layout import is_results_path, results_content_type

DEFAULT_UI_PORT = 7073
RESULTS_PREFIX = "/results/"
VIEWER_PREFIX = "/_viewer/"
"""The viewer bundle's files are served under ``/_viewer/``; its ``index.html`` references them there."""
VIEWER_SEGMENT = "_viewer"

_BASE_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
}
_DATA_CSP = "default-src 'none'; sandbox"
_BUNDLE_CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; "
    "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
_BUNDLE_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".map": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".txt": "text/plain; charset=utf-8",
}
_RANGE = re.compile(r"bytes=(\d*)-(\d*)")
_CHUNK = 64 * 1024


def contained_file(root: str, rel: str) -> str | None:
    """The real path of ``rel`` under ``root`` when it is a regular file inside ``root`` (after resolving symlinks)."""
    try:
        real_root = os.path.realpath(root, strict=True)
        real = os.path.realpath(os.path.join(real_root, *rel.split("/")), strict=True)
    except OSError:
        return None
    if same_path(real_root, real) or not is_within(real_root, real):
        return None
    return real if os.path.isfile(real) else None


def parse_range(  # noqa: PLR0911 - one return per RFC 9110 case
    header: str | None, size: int
) -> tuple[int, int] | Literal["unsatisfiable"] | None:
    """A single ``bytes=`` range over ``size`` bytes: ``(start, end)``, ``"unsatisfiable"``, or None to ignore."""
    if header is None:
        return None
    m = _RANGE.fullmatch(header.strip())
    if m is None or (m.group(1) == "" and m.group(2) == ""):
        return None
    first, last = m.group(1), m.group(2)
    if first == "":
        n = int(last)
        if n == 0 or size == 0:
            return "unsatisfiable"
        return max(0, size - n), size - 1
    start = int(first)
    if last != "" and int(last) < start:
        return None  # invalid: ignore the header
    if start >= size:
        return "unsatisfiable"
    return start, size - 1 if last == "" else min(int(last), size - 1)


def _segments(target: str) -> list[str] | None:
    """Decoded path segments of a request target, or None for anything malformed or unsafe."""
    if not target.startswith("/"):
        return None
    path = target.split("?", 1)[0]
    out: list[str] = []
    for raw in path[1:].split("/"):
        try:
            s = unquote(raw, errors="strict")
        except UnicodeDecodeError:
            return None
        if "/" in s or "\\" in s or "\0" in s:
            return None
        out.append(s)
    return None if "" in out[:-1] else out


_INTRO = (
    "<p>The viewer is not bundled with this build. Run files are served read-only under "
    f"<code>{RESULTS_PREFIX}</code>; start with "
    f'<a href="{RESULTS_PREFIX}index.json"><code>{RESULTS_PREFIX}index.json</code></a>, '
    "or pass <code>--bundle &lt;dir&gt;</code> to serve a viewer build.</p>"
)


def placeholder_page(directory: str) -> str:
    """The page served at ``/`` when no viewer bundle is available: the newest runs, linking to their JSON."""
    runs = (read_runs_index(directory) or [])[:50]

    def esc(v: object) -> str:
        return html.escape(str(v), quote=True)

    rows: list[str] = []
    for r in runs:
        counts = as_doc(r.get("counts")) or {}
        text = ", ".join(f"{n} {k}" for k, n in counts.items() if isinstance(n, int) and n > 0)
        href = RESULTS_PREFIX + quote(str(r.get("path")), safe="/")
        rows.append(
            f'<tr><td>{esc(r.get("status"))}</td><td><a href="{esc(href)}">{esc(r.get("id"))}</a></td>'
            f"<td>{esc(r.get('mode'))}</td><td>{esc(r.get('language'))}</td><td>{esc(r.get('started_at'))}</td>"
            f"<td>{esc(text)}</td></tr>"
        )
    table = (
        '<div class="table"><table>\n<tr><th>Status</th><th>Run</th><th>Mode</th><th>Language</th><th>Started</th>'
        "<th>Cases</th></tr>\n" + "\n".join(rows) + "\n</table></div>"
        if runs
        else "<p>No runs yet. Run <code>viewport-evals run</code> and refresh.</p>"
    )
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Viewport Evals results</title>
<style>
:root {{ color-scheme: light dark; --fg: #1a1a1a; --muted: #666; --bg: #fff; --line: #e4e4e4; }}
@media (prefers-color-scheme: dark) {{ :root {{ --fg: #ececec; --muted: #9a9a9a; --bg: #141414; --line: #2c2c2c; }} }}
body {{ margin: 0; padding: 32px 16px; font: 14px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }}
main {{ max-width: 960px; margin: 0 auto; }}
h1 {{ font-size: 20px; margin: 0 0 8px; }}
p {{ color: var(--muted); margin: 0 0 24px; }}
code {{ font: 13px ui-monospace, monospace; }}
.table {{ overflow-x: auto; }}
table {{ border-collapse: collapse; width: 100%; }}
th, td {{ text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); white-space: nowrap; }}
th {{ color: var(--muted); font-weight: 500; }}
a {{ color: inherit; }}
</style>
</head>
<body>
<main>
<h1>Viewport Evals results</h1>
{_INTRO}
{table}
</main>
</body>
</html>
"""


class _Handler(BaseHTTPRequestHandler):
    server_version = "viewport-evals"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    directory: ClassVar[str] = ""
    bundle: ClassVar[str | None] = None

    def log_message(self, format: str, *args: Any) -> None:
        return None

    # The stdlib error page is HTML; every error here is JSON.
    def send_error(self, code: int, message: str | None = None, explain: str | None = None) -> None:
        self._fail(
            code, {404: "not_found", 501: "not_implemented"}.get(code, "bad_request" if code < 500 else "internal")
        )

    def _headers(self, status: int, headers: dict[str, str]) -> None:
        self.send_response(status)
        for k, v in {**_BASE_HEADERS, **headers}.items():
            self.send_header(k, v)
        self.end_headers()

    def _send(self, status: int, headers: dict[str, str], body: bytes) -> None:
        self._headers(status, {**headers, "Content-Length": str(len(body))})
        if self.command != "HEAD":
            self.wfile.write(body)

    def _fail(self, status: int, error: str, headers: dict[str, str] | None = None) -> None:
        body = (json.dumps({"error": error}) + "\n").encode()
        self._send(
            status,
            {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
                "Content-Security-Policy": _DATA_CSP,
                **(headers or {}),
            },
            body,
        )

    def _send_file(self, path: str, headers: dict[str, str]) -> None:
        with open(path, "rb") as f:
            st = os.fstat(f.fileno())
            size = st.st_size
            base = {**headers, "Accept-Ranges": "bytes", "Last-Modified": formatdate(st.st_mtime, usegmt=True)}
            span = parse_range(self.headers.get("Range"), size)
            if span == "unsatisfiable":
                self._fail(416, "range_not_satisfiable", {"Content-Range": f"bytes */{size}"})
                return
            start, end = span if span is not None else (0, size - 1)
            length = 0 if size == 0 else end - start + 1
            head = {**base, "Content-Length": str(length)}
            if span is not None:
                head["Content-Range"] = f"bytes {start}-{end}/{size}"
            self._headers(206 if span is not None else 200, head)
            if self.command == "HEAD":
                return
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(_CHUNK, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def _handle(self) -> None:  # noqa: PLR0911 - one return per route, mirrors server.ts
        port = cast("tuple[str, int]", self.server.server_address)[1]
        # Whitespace around a field value is not part of it (RFC 9110 5.5); Node's parser drops it the same way.
        host = (self.headers.get("Host") or "").strip(" \t").lower()
        if host not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            self._fail(403, "forbidden_host")
            return
        segments = _segments(self.path)
        if segments is None:
            self._fail(400, "bad_request")
            return
        if segments[0] == "results":
            rel = "/".join(segments[1:])
            file = contained_file(self.directory, rel) if is_results_path(rel) else None
            if file is None:
                self._fail(404, "not_found")
                return
            self._send_file(
                file,
                {
                    "Content-Type": results_content_type(rel),
                    "Cache-Control": "no-store",
                    "Content-Security-Policy": _DATA_CSP,
                },
            )
            return
        if segments[0] == VIEWER_SEGMENT:
            self._viewer_file(segments[1:])
            return
        # Every other path is the app shell: the viewer routes on the client.
        if self.bundle is None:
            body = placeholder_page(self.directory).encode()
            headers = {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}
            self._send(200, {**headers, "Content-Security-Policy": _PAGE_CSP}, body)
            return
        index = contained_file(self.bundle, "index.html")
        if index is None:
            self._fail(404, "not_found")
            return
        headers = {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache"}
        self._send_file(index, {**headers, "Content-Security-Policy": _BUNDLE_CSP})

    def _viewer_file(self, segments: list[str]) -> None:
        """The viewer's own files: only a bundle's, only known types, never a dotfile or a symlink out."""
        rel = "/".join(segments)
        kind = _BUNDLE_TYPES.get(os.path.splitext(rel)[1].lower())
        safe = rel != "" and not any(s == "" or s.startswith(".") for s in segments)
        file = contained_file(self.bundle, rel) if self.bundle is not None and safe and kind is not None else None
        if file is None or kind is None:
            self._fail(404, "not_found")
            return
        headers = {"Content-Type": kind, "Cache-Control": "public, max-age=3600"}
        self._send_file(file, {**headers, "Content-Security-Policy": _BUNDLE_CSP})

    def do_GET(self) -> None:
        try:
            self._handle()
        except (BrokenPipeError, ConnectionResetError):
            return

    def do_HEAD(self) -> None:
        self.do_GET()

    def _not_allowed(self) -> None:
        self._fail(405, "method_not_allowed", {"Allow": "GET, HEAD"})

    do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _not_allowed


class _LoopbackHTTPServer(ThreadingHTTPServer):
    """Binds without ``HTTPServer.server_bind``'s ``socket.getfqdn`` reverse lookup, which can block for many
    seconds on hosts with slow DNS (seen on macOS CI) before the server is reachable. We only ever bind loopback.

    On Windows ``SO_REUSEADDR`` lets a second server bind a port another one is listening on (and then hang, never
    receiving a request), so there the port is taken with ``SO_EXCLUSIVEADDRUSE`` and an in-use port fails to bind,
    as it does on POSIX."""

    allow_reuse_address = os.name != "nt"

    def server_bind(self) -> None:
        exclusive: int | None = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if exclusive is not None:
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        socketserver.TCPServer.server_bind(self)
        host, port = cast("tuple[str, int]", self.server_address)[:2]
        self.server_name = host
        self.server_port = port


class ResultsServer:
    """``viewport-evals ui``'s server: ``start()`` binds 127.0.0.1, ``serve_forever()`` or ``serve_in_thread()``."""

    def __init__(self, directory: str, *, port: int = DEFAULT_UI_PORT, bundle: str | None = None) -> None:
        handler = type("ResultsHandler", (_Handler,), {"directory": directory, "bundle": bundle})
        self.httpd = _LoopbackHTTPServer(("127.0.0.1", port), handler)
        self.httpd.daemon_threads = True
        self.port: int = cast("tuple[str, int]", self.httpd.server_address)[1]
        self.url = f"http://127.0.0.1:{self.port}/"
        self._thread: threading.Thread | None = None
        self._serving = False

    def serve_forever(self) -> None:
        self._serving = True
        self.httpd.serve_forever(poll_interval=0.2)

    def serve_in_thread(self) -> ResultsServer:
        self._serving = True
        self._thread = threading.Thread(target=self.serve_forever, name="viewport-evals-ui", daemon=True)
        self._thread.start()
        return self

    def close(self) -> None:
        if self._serving:
            self.httpd.shutdown()
        self.httpd.server_close()
        if self._thread is not None:
            self._thread.join()

    def __enter__(self) -> ResultsServer:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
