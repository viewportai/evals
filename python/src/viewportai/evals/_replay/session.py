"""The recorder/replayer core.

Transport-neutral: interceptors (httpx, the proxy) turn their traffic into a ``WireRequest``, call ``handle`` or
``ahandle``, and stream the ``ServedResponse`` back. The TypeScript twin is ``ts/src/replay/session.ts``.
"""

from __future__ import annotations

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
    ReplayMiss,
    ReplayMode,
    ServedResponse,
    Upstream,
    WireRequest,
    WireResponse,
)
from .diff import JsonDiff, diff_json
from .errors import ReplayMissError, ReplayUnusedError
from .key import JsonValue, match_key, to_json_text
from .normalize import (
    DEFAULT_HOSTS,
    DEFAULT_IGNORE,
    NormalizedRequest,
    decode_utf8,
    host_matcher,
    mask_json,
    mask_secrets,
    normalize_request,
    parse_json,
    remove_path,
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
        ignore: Sequence[str] = (),
        redact: Redactor | None = None,
    ) -> None:
        if mode not in _MODES:
            raise ValueError(f"ReplaySession: mode must be one of {', '.join(_MODES)}; got {mode!r}")
        self.mode: ReplayMode = mode
        self._match_host = host_matcher([*DEFAULT_HOSTS, *hosts])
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
        return self.mode != "passthrough" and self._match_host(url)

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
        exchange = self._to_exchange(prepared, wire)
        with self._lock:
            self._recorded_count += 1
            if self.mode != "passthrough" and not is_transient_status(wire.status):
                self._exchanges.append(exchange)
        return serve(exchange, replayed=False)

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
        content_type = wire.headers.get("content-type")
        response: ExchangeResponse = {"status": wire.status}
        if content_type is not None:
            response["headers"] = {"content-type": content_type}
        if content_type is not None and content_type.lower().startswith("text/event-stream"):
            events = parse_sse(decode_utf8(wire.body))
            for e in events:
                if "data" in e:
                    e["data"] = mask_secrets(e["data"])
            response["events"] = events
        elif wire.body:
            text = decode_utf8(wire.body)
            ok, parsed = parse_json(text)
            # A JSON string literal is stored as its raw text, so "a string body is served verbatim" holds.
            response["body"] = mask_secrets(text) if not ok or isinstance(parsed, str) else mask_json(parsed)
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


def _default_content_type(response: ExchangeResponse) -> str:
    if "events" in response:
        return "text/event-stream; charset=utf-8"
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
        text = body if isinstance(body, str) else to_json_text(body)
        chunks = [text.encode("utf-8")]
    return ServedResponse(status=response["status"], headers=headers, chunks=chunks, replayed=replayed)
