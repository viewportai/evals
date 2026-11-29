"""Internal helpers shared by the capture adapters: events tagged with a capture source, usage normalization
(``input_tokens`` includes cache reads and writes, as in trajectory/v1), timing on core's ambient clock, pairing of
model-issued tool calls with the results sent back in the next request, and an httpx transport that observes a
provider client's traffic. Same conventions as ts/src/capture.

Not public API. Every adapter emits through core's ambient sink (a no-op outside a ``trace()`` scope) or an
explicit sink.
"""

from __future__ import annotations

import functools
import json
import math
import sys
from collections.abc import AsyncIterator, Callable, Iterator, Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

import httpx
from viewportai.core import SinkLike, current_clock, emit, iso_timestamp, to_error_info

from ._dedupe import SOURCE_ATTRIBUTE, CaptureSource
from ._replay.sse import parse_sse
from ._replay.transport import register_client_host

Json = dict[str, Any]


def obj(v: object) -> Json:
    return dict(v) if isinstance(v, Mapping) else {}  # pyright: ignore[reportUnknownArgumentType]


def arr(v: object) -> list[Any]:
    """``v`` when it is a list, else an empty list (untyped provider JSON)."""
    return list(v) if isinstance(v, list) else []  # pyright: ignore[reportUnknownArgumentType]


def emit_captured(event: Mapping[str, Any], source: CaptureSource, *, sink: SinkLike | None = None) -> None:
    """Emit ``event`` tagged with its capture source, so ``trace()`` can dedupe layers that saw the same call."""
    attributes = {**obj(event.get("attributes")), SOURCE_ATTRIBUTE: source}
    emit({**event, "attributes": attributes}, sink=sink)


@dataclass(frozen=True, slots=True)
class Timer:
    """A started timer on the ambient clock (a FakeClock in tests)."""

    t0: float = field(default_factory=lambda: current_clock().now())

    @property
    def started_at(self) -> str:
        return iso_timestamp(self.t0)

    def elapsed(self) -> float:
        return round((current_clock().now() - self.t0) * 1000) / 1000


def _num(v: object) -> float | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        return None
    return v


def usage_of(
    *,
    input: object = None,
    uncached_input: object = None,
    output: object = None,
    cache_read: object = None,
    cache_write: object = None,
    reasoning: object = None,
    cost_usd: object = None,
) -> Json | None:
    """Core Usage from parts. ``uncached_input`` excludes cache reads and writes (Anthropic style); ``input``
    includes them (OpenAI, OTel style)."""
    read, write, unc = _num(cache_read), _num(cache_write), _num(uncached_input)
    inp = _num(input)
    if inp is None and unc is not None:
        inp = unc + (read or 0) + (write or 0)
    usage = {
        "input_tokens": inp,
        "output_tokens": _num(output),
        "cache_read_tokens": read or None,
        "cache_write_tokens": write or None,
        "reasoning_tokens": _num(reasoning) or None,
        "cost_usd": _num(cost_usd),
    }
    out = {k: v for k, v in usage.items() if v is not None}
    return out or None


def model_call_event(
    *,
    model: str,
    provider: str | None = None,
    response_id: str | None = None,
    usage: Json | None = None,
    finish_reason: str | None = None,
    timer: Timer | None = None,
    error: object = None,
) -> Json:
    """A ``model_call`` event with only the fields that are known."""
    e: Json = {
        "type": "model_call",
        "model": model,
        "provider": provider,
        "response_id": response_id,
        "usage": usage,
        "finish_reason": finish_reason,
        "started_at": timer.started_at if timer else None,
        "latency_ms": timer.elapsed() if timer else None,
        "error": to_error_info(error).model_dump() if error is not None else None,
    }
    return {k: v for k, v in e.items() if v is not None}


def tool_call_event(**fields: Any) -> Json:
    return {"type": "tool_call", **{k: v for k, v in fields.items() if v is not None}}


def parse_args(raw: object) -> object:
    """Parse a JSON string; on failure return the raw string (tool arguments as the model wrote them)."""
    if not isinstance(raw, str):
        return raw
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except ValueError:
        return raw


def text_of(content: object) -> object:
    """Text of a tool result payload (a string, or a list of text blocks)."""
    items = arr(content)
    if not items and not isinstance(content, list):
        return parse_args(content)
    blocks = [obj(b) for b in items]
    if all(b.get("type") == "text" for b in blocks):
        return parse_args("".join(str(b.get("text", "")) for b in blocks))
    return items


class ToolCallPairing:
    """Pairs tool calls a model issued with the results the caller sends back in its next request. Client wrappers
    see only the HTTP conversation, so a tool call is emitted when its result arrives (or never)."""

    def __init__(self) -> None:
        self._pending: dict[str, tuple[str, object, float]] = {}

    def issued(self, call_id: str, name: str, args: object) -> None:
        self._pending[call_id] = (name, args, current_clock().now())

    def resolved(self, call_id: str, *, result: object = None, error: str | None = None) -> Json | None:
        p = self._pending.pop(call_id, None)
        if p is None:
            return None
        name, args, at = p
        outcome: Json = {"error": {"type": "ToolError", "message": error}} if error is not None else {"result": result}
        return {
            "type": "tool_call",
            "tool_name": name,
            "call_id": call_id,
            "args": args,
            **outcome,
            "started_at": iso_timestamp(at),
            "latency_ms": round((current_clock().now() - at) * 1000) / 1000,
        }


# ---------------------------------------------------------------- httpx observation

_ERROR_TYPES = {
    400: "BadRequestError",
    401: "AuthenticationError",
    403: "PermissionDeniedError",
    404: "NotFoundError",
    409: "ConflictError",
    422: "UnprocessableEntityError",
}


@dataclass(frozen=True, slots=True)
class Exchange:
    """One finished provider round trip, decoded."""

    path: str
    request: Json
    status: int
    body: object
    """Parsed JSON body, or the list of SSE ``data`` payloads (parsed) for a streamed response."""
    streamed: bool


class Observer(Protocol):
    def request(self, path: str, body: Json) -> None: ...
    def response(self, exchange: Exchange, timer: Timer) -> None: ...
    def failure(self, path: str, body: Json, status: int, error: Exception, timer: Timer) -> None: ...


def api_error(status: int, body: object) -> Exception:
    """The SDK-style error for a non-retryable 4xx (same class names in the anthropic and openai SDKs)."""
    message = obj(obj(body).get("error")).get("message") or f"HTTP {status}"
    cls: type[Exception] = type(_ERROR_TYPES.get(status, "APIStatusError"), (Exception,), {})
    return cls(str(message))


def _decode(raw: bytes, headers: httpx.Headers) -> tuple[object, bool]:
    text = httpx.Response(200, headers=headers, stream=httpx.ByteStream(raw)).read().decode("utf-8", "replace")
    if "text/event-stream" in headers.get("content-type", ""):
        events: list[object] = []
        for ev in parse_sse(text):
            data = ev.get("data")
            if data is None or data.strip() == "[DONE]":
                continue
            events.append(parse_args(data))
        return events, True
    return parse_args(text), False


def _request_json(request: Any) -> Json:
    try:
        return obj(json.loads(request.content or b"{}"))
    except Exception:
        return {}


def _finish(
    observer: Observer, path: str, req: Json, status: int, headers: dict[str, str], raw: bytes, timer: Timer
) -> None:
    body, streamed = _decode(raw, httpx.Headers(headers))
    if status >= 400:
        if status in (408, 429) or status >= 500:
            return  # the SDK retries these; a request that never returned is not a model call
        observer.failure(path, req, status, api_error(status, body), timer)
        return
    observer.response(Exchange(path, req, status, body, streamed), timer)


@functools.cache
def _transports(mod: Any) -> tuple[Any, Any]:
    """Observing sync and async transports for one httpx flavor (``httpx`` or ``httpx2``): each response stream must be
    an instance of that module's own stream classes."""

    class SyncTap(mod.SyncByteStream):  # type: ignore[misc]
        def __init__(self, inner: Any, done: Callable[[bytes], None]) -> None:
            self._inner, self._done, self._buf, self._closed = inner, done, bytearray(), False

        def __iter__(self) -> Iterator[bytes]:
            for chunk in self._inner:
                self._buf.extend(chunk)
                yield chunk

        def close(self) -> None:
            if not self._closed:
                self._closed = True
                self._inner.close()
                self._done(bytes(self._buf))

    class AsyncTap(mod.AsyncByteStream):  # type: ignore[misc]
        def __init__(self, inner: Any, done: Callable[[bytes], None]) -> None:
            self._inner, self._done, self._buf, self._closed = inner, done, bytearray(), False

        async def __aiter__(self) -> AsyncIterator[bytes]:
            async for chunk in self._inner:
                self._buf.extend(chunk)
                yield chunk

        async def aclose(self) -> None:
            if not self._closed:
                self._closed = True
                await self._inner.aclose()
                self._done(bytes(self._buf))

    class Sync(mod.BaseTransport):  # type: ignore[misc]
        """Wraps a client's transport and reports matching provider exchanges to ``observer``."""

        def __init__(self, inner: Any, observer: Observer, paths: tuple[str, ...]) -> None:
            self.inner, self.observer, self.paths = inner, observer, paths

        def handle_request(self, request: Any) -> Any:
            # A client pointed at a gateway (OpenRouter, LiteLLM, Azure) records and replays without `replay.hosts`.
            register_client_host(request.url)
            if not request.url.path.endswith(self.paths):
                return self.inner.handle_request(request)
            req = _request_json(request)
            self.observer.request(request.url.path, req)
            timer = Timer()
            response = self.inner.handle_request(request)
            status, headers, path = response.status_code, dict(response.headers), request.url.path
            loaded = getattr(response, "_content", None)
            if isinstance(loaded, bytes):  # an in-memory response (a mock): its stream is never read
                _finish(self.observer, path, req, status, headers, loaded, timer)
            else:
                response.stream = SyncTap(
                    response.stream, lambda raw: _finish(self.observer, path, req, status, headers, raw, timer)
                )
            return response

        def close(self) -> None:
            self.inner.close()

    class Async(mod.AsyncBaseTransport):  # type: ignore[misc]
        def __init__(self, inner: Any, observer: Observer, paths: tuple[str, ...]) -> None:
            self.inner, self.observer, self.paths = inner, observer, paths

        async def handle_async_request(self, request: Any) -> Any:
            register_client_host(request.url)
            if not request.url.path.endswith(self.paths):
                return await self.inner.handle_async_request(request)
            req = _request_json(request)
            self.observer.request(request.url.path, req)
            timer = Timer()
            response = await self.inner.handle_async_request(request)
            status, headers, path = response.status_code, dict(response.headers), request.url.path
            loaded = getattr(response, "_content", None)
            if isinstance(loaded, bytes):  # an in-memory response (a mock): its stream is never read
                _finish(self.observer, path, req, status, headers, loaded, timer)
            else:
                response.stream = AsyncTap(
                    response.stream, lambda raw: _finish(self.observer, path, req, status, headers, raw, timer)
                )
            return response

        async def aclose(self) -> None:
            await self.inner.aclose()

    return Sync, Async


_PATCHED = "_viewportai_evals_observed"


def http_module_of(client: object) -> Any:
    """``httpx`` or ``httpx2``: the flavor an httpx client (or an SDK's subclass of one) is built on."""
    for cls in type(client).__mro__:
        root = cls.__module__.split(".")[0]
        if root in ("httpx", "httpx2"):
            return sys.modules[root]
    return None


def sdk_http_module(sdk: str) -> Any:
    """The httpx flavor an SDK package (``anthropic``, ``openai``) builds its clients on."""
    base = sys.modules.get(f"{sdk}._base_client")
    if base is not None and hasattr(base, "httpx2"):
        return base.httpx2
    return httpx


def observe_client(client: object, observer: Observer, paths: tuple[str, ...]) -> bool:
    """Install an observing transport on an SDK client's httpx or httpx2 client (``client._client``). Idempotent."""
    http: Any = getattr(client, "_client", None)
    if http is None or getattr(http, _PATCHED, False):
        return False
    mod = http_module_of(http)
    if mod is None:
        return False
    sync, async_ = _transports(mod)
    inner = http._transport  # pyright: ignore[reportPrivateUsage]
    if isinstance(http, mod.AsyncClient):
        http._transport = async_(inner, observer, paths)  # pyright: ignore[reportPrivateUsage]
    elif isinstance(http, mod.Client):
        http._transport = sync(inner, observer, paths)  # pyright: ignore[reportPrivateUsage]
    else:
        return False
    setattr(http, _PATCHED, True)
    return True
