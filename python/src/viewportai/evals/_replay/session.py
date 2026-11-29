"""The recorder/replayer core.

Transport-neutral: interceptors (httpx, the proxy) turn their traffic into a ``WireRequest``, call ``handle`` or
``ahandle``, and stream the ``ServedResponse`` back. The TypeScript twin is ``ts/src/replay/session.ts``.
"""

from __future__ import annotations

import base64
import copy
import threading
from collections import deque
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, get_args

from ._types import (
    AsyncUpstream,
    Exchange,
    ExchangeResponse,
    Redactor,
    ReplayBlocked,
    ReplayMiss,
    ReplayMode,
    ServedResponse,
    Upstream,
    WireRequest,
    WireResponse,
)
from .diff import JsonDiff, diff_json
from .errors import ReplayBlockedError, ReplayMissError, ReplayUnusedError
from .key import JsonValue, match_key, stable_json
from .normalize import (
    DEFAULT_HOSTS,
    DEFAULT_IGNORE,
    Egress,
    NormalizedRequest,
    decode_utf8_strict,
    egress_decision,
    host_port_matcher,
    is_loopback,
    is_textual_type,
    json_numbers_lossless,
    mask_json,
    mask_secrets,
    normalize_request,
    parse_json,
    remove_path,
    url_port,
)
from .sse import format_sse_event, parse_sse

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

    import httpx

_MODES: tuple[str, ...] = get_args(ReplayMode)


def is_transient_status(status: int) -> bool:
    """Transient failures are served to the caller but never stored, so replays do not re-enact provider hiccups."""
    return status in (408, 429) or status >= 500


def _route(method: str, host: str, path: str) -> str:
    return f"{method} {host}{path}"


@dataclass(frozen=True, slots=True)
class _Prepared:
    request: NormalizedRequest
    key: str


class ReplaySession:
    """Record and replay model calls.

    ``exchanges`` is usually a fixture's ``runs[i].exchanges``. Thread-safe: one session may serve concurrent
    requests from several threads or tasks.
    """

    def __init__(
        self,
        *,
        mode: ReplayMode,
        exchanges: Iterable[Exchange] = (),
        hosts: Sequence[str] = (),
        allow_hosts: Sequence[str] = (),
        ignore: Sequence[str] = (),
        redact: Redactor | None = None,
    ) -> None:
        if mode not in _MODES:
            raise ValueError(f"ReplaySession: mode must be one of {', '.join(_MODES)}; got {mode!r}")
        self.mode: ReplayMode = mode
        self._hosts: list[str] = [*DEFAULT_HOSTS, *hosts]
        self._match_provider = host_port_matcher(self._hosts)
        self._allow_hosts: tuple[str, ...] = tuple(allow_hosts)
        self._match_allow = host_port_matcher(self._allow_hosts, loopback_alias=True)
        self._open_scopes = 0
        self._closed = False
        self._own_ports: set[int] = set()
        self._blocked: list[ReplayBlocked] = []
        self._ignore: tuple[str, ...] = (*DEFAULT_IGNORE, *ignore)
        self._redact = redact
        self._lock = threading.Lock()
        self._recorded: list[Exchange] = list(exchanges) if mode in ("replay", "auto") else []
        self._queues: dict[str, deque[int]] = {}
        self._used: set[int] = set()
        self._exchanges: list[Exchange] = []
        self._misses: list[ReplayMiss] = []
        self._recorded_count = 0
        for index, exchange in enumerate(self._recorded):
            self._enqueue(exchange["key"], index)
            # Also index under the key recomputed with today's ignore list, so adding an `ignore` path does not
            # force a re-record. The stored key still wins when both exist.
            recomputed = self._rekey(exchange)
            if recomputed != exchange["key"]:
                self._enqueue(recomputed, index)

    @property
    def exchanges(self) -> list[Exchange]:
        """Exchanges this session used or recorded, in completion order: what a fixture should store."""
        with self._lock:
            return list(self._exchanges)

    @property
    def misses(self) -> list[ReplayMiss]:
        """Requests that found no recording in ``replay`` mode."""
        with self._lock:
            return list(self._misses)

    @property
    def blocked(self) -> list[ReplayBlocked]:
        """Connections strict replay refused. Any entry fails the run, even when the agent caught the error."""
        with self._lock:
            return list(self._blocked)

    @property
    def allow_hosts(self) -> tuple[str, ...]:
        """The hosts strict replay lets through."""
        return self._allow_hosts

    def allow_own_port(self, port: int) -> None:
        """Let connections to this loopback port through: the session's own replay proxy."""
        with self._lock:
            self._own_ports.add(port)

    @property
    def has_own_proxy(self) -> bool:
        """True when a replay proxy serves this session (child processes then keep 127.0.0.1 reachable)."""
        return bool(self._own_ports)

    @property
    def closed(self) -> bool:
        """True once every scope this session opened has ended. Its late traffic is refused."""
        return self._closed

    def open(self) -> None:
        """A scope opened (``replay_scope`` calls this)."""
        with self._lock:
            self._open_scopes += 1
            self._closed = False

    def release(self) -> None:
        """A scope ended. When the last one ends the session closes."""
        with self._lock:
            self._open_scopes = max(0, self._open_scopes - 1)
            if self._open_scopes == 0:
                self._closed = True

    @property
    def strict(self) -> bool:
        """True in ``replay`` mode: nothing without a recording reaches the network."""
        return self.mode == "replay"

    @property
    def recorded_count(self) -> int:
        """Real provider calls made through this session. Anything above zero spent money."""
        return self._recorded_count

    @property
    def unused(self) -> list[Exchange]:
        """Recorded exchanges never requested so far."""
        with self._lock:
            return [e for i, e in enumerate(self._recorded) if i not in self._used]

    def matches(self, url: httpx.URL) -> bool:
        """Whether an interceptor should hand this URL over. Non-provider hosts and ``passthrough`` stay live."""
        return self.egress(url.host, url_port(url)) == "serve"

    def egress(self, host: str, port: int) -> Egress:
        """What to do with a connection to ``host:port``: serve it here, let it through, or block it."""
        # After its scope ends a recording session has nowhere to store an exchange, and a strict one must not leak.
        if self._closed and self.mode != "passthrough":
            return "block"
        if self.mode == "passthrough":
            return "allow"
        if is_loopback(host) and port in self._own_ports:
            return "allow"
        return egress_decision(host, port, self._match_provider, self._match_allow, self.strict)

    def proxy_egress(self, host: str, port: int) -> Egress:
        """Where the replay proxy may send a request for ``host:port``, whatever the mode.

        ``serve`` a provider host through ``handle``, ``allow`` an allow-listed host live (never stored), or
        ``block`` anything else. The proxy is reachable from other local processes, so it never relays to an
        arbitrary host.
        """
        with self._lock:
            match_provider = self._match_provider
        if match_provider(host, port):
            return "serve"
        if self._match_allow(host, port):
            return "allow"
        return "block"

    def add_host(self, host_or_url: str | httpx.URL) -> None:
        """Record and replay this host too (a ``wrap()``ed client registers its base URL host).

        Accepts a host pattern or a URL; a no-op for hosts already covered.
        """
        text = str(host_or_url)
        if "://" in text:
            import httpx as _httpx  # noqa: PLC0415

            try:
                url = _httpx.URL(text)
            except Exception:  # a malformed base URL registers nothing
                return
            host = url.host if url.port is None else f"{url.host}:{url.port}"
        else:
            host = text
        with self._lock:
            if not host or host in self._hosts:
                return
            self._hosts.append(host)
            self._match_provider = host_port_matcher(self._hosts)

    def block(self, host: str, port: int, transport: str) -> ReplayBlockedError:
        """Count a refused connection and return the error to raise in the caller."""
        bare = host[1:-1] if host.startswith("[") and host.endswith("]") else host
        error = ReplayBlockedError(bare, port, transport, after_scope=self._closed)
        with self._lock:
            self._blocked.append(ReplayBlocked(bare, port, transport, error.message))
        return error

    def assert_consumed(self) -> None:
        """Raise ``ReplayUnusedError`` when recorded exchanges were never requested."""
        unused = self.unused
        if not unused:
            return
        listed = ", ".join(_route(e["method"], e["host"], e["path"]) for e in unused[:5])
        more = f", and {len(unused) - 5} more" if len(unused) > 5 else ""
        noun = "call was" if len(unused) == 1 else "calls were"
        raise ReplayUnusedError(
            f"{len(unused)} recorded model {noun} never requested: {listed}{more}", unused=len(unused)
        )

    def handle(self, request: WireRequest, upstream: Upstream) -> ServedResponse:
        """Serve one request: from a recording, or from ``upstream`` (recording it unless ``passthrough``)."""
        prepared, hit = self._lookup(request)
        if hit is not None:
            return hit
        return self._finish(prepared, upstream(request))

    async def ahandle(self, request: WireRequest, upstream: AsyncUpstream) -> ServedResponse:
        """Async ``handle``."""
        prepared, hit = self._lookup(request)
        if hit is not None:
            return hit
        return self._finish(prepared, await upstream(request))

    # -- internals -------------------------------------------------------------------------------------------

    def _lookup(self, request: WireRequest) -> tuple[_Prepared, ServedResponse | None]:
        normalized = normalize_request(request.method, request.url, request.body, self._ignore)
        key = match_key(method=normalized.method, host=normalized.host, path=normalized.path, body=normalized.body)
        prepared = _Prepared(normalized, key)
        if self.mode in ("replay", "auto"):
            with self._lock:
                hit = self._take(prepared.key)
                if hit is not None:
                    self._exchanges.append(hit)
                    return prepared, serve(hit, replayed=True)
                if self.mode == "replay":
                    error = self._miss_error(prepared)
                    self._misses.append(ReplayMiss(prepared.key, error.method, error.host, error.path, error.message))
                    raise error
        return prepared, None

    def _finish(self, prepared: _Prepared, wire: WireResponse) -> ServedResponse:
        keep = self.mode != "passthrough" and not is_transient_status(wire.status)
        exchange = self._to_exchange(prepared, wire) if keep else None
        with self._lock:
            self._recorded_count += 1
            if exchange is not None:
                self._exchanges.append(exchange)
        # The caller gets exactly what the provider sent; only the stored copy is masked and normalized.
        return serve_wire(wire)

    def _enqueue(self, key: str, index: int) -> None:
        self._queues.setdefault(key, deque()).append(index)

    def _take(self, key: str) -> Exchange | None:
        queue = self._queues.get(key)
        while queue:
            index = queue.popleft()
            if index not in self._used:
                self._used.add(index)
                return self._recorded[index]
        return None

    def _rekey(self, exchange: Exchange) -> str:
        body: JsonValue = copy.deepcopy(exchange["request"].get("body"))
        if isinstance(body, dict):
            for path in self._ignore:
                remove_path(body, path.split("."))
        body = mask_json(body)
        return match_key(method=exchange["method"], host=exchange["host"], path=exchange["path"], body=body)

    def _to_exchange(self, prepared: _Prepared, wire: WireResponse) -> Exchange:
        response = stored_response(wire)
        req = prepared.request
        exchange: Exchange = {
            "key": prepared.key,
            "method": req.method,
            "host": req.host,
            "path": req.path,
            "request": {},
            "response": response,
        }
        if req.body is not None:
            exchange["request"]["body"] = req.body
        return self._redact(exchange) if self._redact is not None else exchange

    def _miss_error(self, prepared: _Prepared) -> ReplayMissError:
        req = prepared.request
        ident: dict[str, Any] = {"key": prepared.key, "method": req.method, "host": req.host, "path": req.path}
        head = f"No recorded model response for {_route(req.method, req.host, req.path)} (replay mode)."
        tail = 'Re-record with mode "record" or "auto" if this change is intentional.'
        same_route = [
            e for e in self._recorded if e["method"] == req.method and e["host"] == req.host and e["path"] == req.path
        ]
        if not same_route:
            others = len(self._recorded)
            if others == 0:
                detail = "The fixture has no recorded exchanges."
            else:
                noun = "exchange" if others == 1 else "exchanges"
                detail = f"Nothing was recorded for this endpoint ({others} recorded {noun} for other endpoints)."
            return ReplayMissError(f"{head}\n{detail}\n{tail}", **ident)
        best: JsonDiff | None = None
        for e in same_route:
            d = diff_json(e["request"].get("body"), req.body)
            if best is None or d.count < best.count:
                best = d
        assert best is not None
        if best.count == 0:
            n = sum(1 for e in same_route if e["key"] == prepared.key or self._rekey(e) == prepared.key)
            noun = "response was" if n == 1 else "responses were"
            detail = (
                f"The request matches a recording, but all {n} recorded {noun} already used "
                "(the agent made more identical calls than when it was recorded)."
            )
            return ReplayMissError(f"{head}\n{detail}\n{tail}", **ident)
        places = "place" if best.count == 1 else "places"
        lines = [head, f"Closest recording differs in {best.count} {places} (recorded -> live):"]
        lines += [f"  {line}" for line in best.lines]
        if best.count > len(best.lines):
            lines.append(f"  ... and {best.count - len(best.lines)} more")
        lines.append(tail)
        return ReplayMissError("\n".join(lines), diff=tuple(best.lines), **ident)


def decide_egress(sessions: Sequence[ReplaySession], host: str, port: int, *, own: bool) -> Egress:
    """What a connection from the current context may do, given the sessions that govern it.

    Its own session's answer, or for a context with no session, ``allow`` only when some open strict session allows
    the host. Session-less traffic is never served.
    """
    if not sessions:
        return "allow"
    if own:
        return sessions[0].egress(host, port)
    return "allow" if any(s.egress(host, port) == "allow" for s in sessions) else "block"


def refuse(sessions: Sequence[ReplaySession], host: str, port: int, transport: str) -> ReplayBlockedError:
    """Count a refused connection on every governing session (so each running case fails) and return the error."""
    errors = [s.block(host, port, transport) for s in sessions]
    return errors[0]


def stored_response(wire: WireResponse) -> ExchangeResponse:
    """The stored form of an upstream response, masked.

    SSE as events; a UTF-8 text body as JSON when every number survives a round trip, else as its raw text; anything
    else as base64 with ``encoding: "base64"``. Only ``content-type`` is kept. The TypeScript twin is
    ``storedResponse``; spec/conformance/replay/storage.yaml pins both.
    """
    content_type = wire.headers.get("content-type")
    response: ExchangeResponse = {"status": wire.status}
    if content_type is not None:
        response["headers"] = {"content-type": content_type}
    if not wire.body:
        return response
    text = decode_utf8_strict(wire.body) if is_textual_type(content_type) else None
    if text is None:
        response["body"] = base64.b64encode(wire.body).decode("ascii")
        response["encoding"] = "base64"
    elif content_type is not None and content_type.lower().startswith("text/event-stream"):
        events = parse_sse(text)
        for e in events:
            if "data" in e:
                e["data"] = mask_secrets(e["data"])
        response["events"] = events
    else:
        ok, parsed = parse_json(text)
        # A JSON string literal, or JSON whose numbers would change in a round trip, is stored as its raw text, so a
        # string body is always served verbatim.
        lossy = ok and parsed is not None and not json_numbers_lossless(text)
        response["body"] = mask_secrets(text) if not ok or isinstance(parsed, str) or lossy else mask_json(parsed)
    return response


_HOP_BY_HOP = frozenset(
    {"connection", "content-encoding", "content-length", "keep-alive", "transfer-encoding", "trailer", "upgrade"}
)


def serve_wire(wire: WireResponse) -> ServedResponse:
    """A live upstream response, served untouched.

    Every header but the hop-by-hop and encoding ones (the body is already decoded), and the exact bytes, split at
    SSE event boundaries for streams so consumers see events arrive.
    """
    headers = {k: v for k, v in wire.headers.items() if k not in _HOP_BY_HOP}
    sse = wire.headers.get("content-type", "").lower().startswith("text/event-stream")
    chunks = _split_events(wire.body) if sse else ([wire.body] if wire.body else [])
    return ServedResponse(status=wire.status, headers=headers, chunks=chunks, replayed=False)


def _split_events(body: bytes) -> list[bytes]:
    """Split SSE bytes after each blank line (``\\n\\n`` or ``\\r\\n\\r\\n``), keeping every byte."""
    out: list[bytes] = []
    start = 0
    i = 0
    n = len(body)
    while i + 1 < n:
        if body[i] == 10 and body[i + 1] == 10:
            out.append(body[start : i + 2])
            start = i + 2
            i += 2
        elif body[i : i + 4] == b"\r\n\r\n":
            out.append(body[start : i + 4])
            start = i + 4
            i += 4
        else:
            i += 1
    if start < n:
        out.append(body[start:])
    return out


def _default_content_type(response: ExchangeResponse) -> str:
    if "events" in response:
        return "text/event-stream; charset=utf-8"
    if response.get("encoding") == "base64":
        return "application/octet-stream"
    if isinstance(response.get("body"), str):
        return "text/plain; charset=utf-8"
    return "application/json"


def serve(exchange: Exchange, *, replayed: bool) -> ServedResponse:
    """Render an exchange as wire chunks: one per SSE event, or one for the whole body."""
    response = exchange["response"]
    headers: dict[str, str] = {}
    stored_type = response.get("headers", {}).get("content-type")
    if stored_type is not None:
        headers["content-type"] = stored_type
    elif "events" in response or "body" in response:
        headers["content-type"] = _default_content_type(response)
    chunks: list[bytes] = []
    if "events" in response:
        chunks = [format_sse_event(e).encode("utf-8") for e in response["events"]]
    elif "body" in response:
        body = response["body"]
        if response.get("encoding") == "base64" and isinstance(body, str):
            chunks = [base64.b64decode(body)]
        else:
            chunks = [(body if isinstance(body, str) else stable_json(body)).encode("utf-8")]
    return ServedResponse(status=response["status"], headers=headers, chunks=chunks, replayed=replayed)
