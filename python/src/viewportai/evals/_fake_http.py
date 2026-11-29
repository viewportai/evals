"""HTTP fakes of the Anthropic Messages API and the OpenAI Chat Completions and Responses APIs, driven by a Script.
They speak the wire format, so the real SDKs (and anything built on them) run unchanged. Byte-for-byte the same
responses as ts/src/testing/targets/http.ts."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, cast

import httpx

from ._capture import arr, obj
from ._errors import ViewportEvalsError

if TYPE_CHECKING:
    from .testing import ResolvedCall, ResolvedTurn, Script

Json = dict[str, Any]


def _dumps(v: object) -> str:
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)


class _Raw:
    """A response before it is bound to an httpx flavor."""

    __slots__ = ("body", "content_type", "status")

    def __init__(self, status: int, content_type: str, body: bytes) -> None:
        self.status, self.content_type, self.body = status, content_type, body


def _sse(events: list[tuple[str | None, object]], *, done: bool = False) -> _Raw:
    parts = [(f"event: {name}\n" if name else "") + f"data: {_dumps(data)}\n\n" for name, data in events]
    if done:
        parts.append("data: [DONE]\n\n")
    return _Raw(200, "text/event-stream", "".join(parts).encode())


def _json(value: object, status: int = 200) -> _Raw:
    return _Raw(status, "application/json", _dumps(value).encode())


def _tool_names(tools: object) -> list[str]:
    return [
        str(obj(t).get("name") or obj(obj(t).get("function")).get("name") or obj(t).get("type") or "")
        for t in arr(tools)
    ]


def _args_text(c: ResolvedCall) -> str:
    return c.raw if c.raw is not None else _dumps(c.args)


# ---------------------------------------------------------------- Anthropic Messages


def _anthropic_usage(t: ResolvedTurn) -> Json:
    read = t.usage.get("cache_read_tokens", 0)
    write = t.usage.get("cache_write_tokens", 0)
    return {
        "input_tokens": t.usage["input_tokens"] - read - write,
        "output_tokens": t.usage["output_tokens"],
        "cache_read_input_tokens": read,
        "cache_creation_input_tokens": write,
    }


def anthropic_message(t: ResolvedTurn) -> Json:
    """A full Anthropic ``Message`` for a served turn."""
    content: list[Json] = [{"type": "text", "text": t.text}] if t.text else []
    content += [
        {"type": "tool_use", "id": c.id, "name": c.name, "input": c.raw if c.raw is not None else c.args}
        for c in t.calls
    ]
    return {
        "id": t.response_id,
        "type": "message",
        "role": "assistant",
        "model": t.model,
        "content": content,
        "stop_reason": "tool_use" if t.calls else "end_turn",
        "stop_sequence": None,
        "usage": _anthropic_usage(t),
    }


def _anthropic_stream(t: ResolvedTurn) -> _Raw:
    usage = _anthropic_usage(t)
    start: Json = {**anthropic_message(t), "content": [], "stop_reason": None, "usage": {**usage, "output_tokens": 1}}
    events: list[tuple[str | None, object]] = [("message_start", {"type": "message_start", "message": start})]
    index = 0
    if t.text:
        empty: Json = {"type": "text", "text": ""}
        text: Json = {"type": "text_delta", "text": t.text}
        events += [
            ("content_block_start", {"type": "content_block_start", "index": index, "content_block": empty}),
            ("content_block_delta", {"type": "content_block_delta", "index": index, "delta": text}),
            ("content_block_stop", {"type": "content_block_stop", "index": index}),
        ]  # fmt: skip
        index += 1
    for c in t.calls:
        block: Json = {"type": "tool_use", "id": c.id, "name": c.name, "input": {}}
        delta = {"type": "input_json_delta", "partial_json": _args_text(c)}
        events += [
            ("content_block_start", {"type": "content_block_start", "index": index, "content_block": block}),
            ("content_block_delta", {"type": "content_block_delta", "index": index, "delta": delta}),
            ("content_block_stop", {"type": "content_block_stop", "index": index}),
        ]
        index += 1
    stop = "tool_use" if t.calls else "end_turn"
    out: Json = {"output_tokens": t.usage["output_tokens"]}
    end: Json = {"stop_reason": stop, "stop_sequence": None}
    events += [
        ("message_delta", {"type": "message_delta", "delta": end, "usage": out}),
        ("message_stop", {"type": "message_stop"}),
    ]  # fmt: skip
    return _sse(events)


# ---------------------------------------------------------------- OpenAI Chat Completions


def _chat_usage(t: ResolvedTurn) -> Json:
    return {
        "prompt_tokens": t.usage["input_tokens"],
        "completion_tokens": t.usage["output_tokens"],
        "total_tokens": t.usage["input_tokens"] + t.usage["output_tokens"],
        "prompt_tokens_details": {"cached_tokens": t.usage.get("cache_read_tokens", 0)},
    }


def chat_completion(t: ResolvedTurn) -> Json:
    """A full ``chat.completion`` for a served turn."""
    message: Json = {"role": "assistant", "content": t.text or None, "refusal": None}
    if t.calls:
        message["tool_calls"] = [
            {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": _args_text(c)}} for c in t.calls
        ]
    return {
        "id": t.response_id,
        "object": "chat.completion",
        "created": 0,
        "model": t.model,
        "choices": [{"index": 0, "message": message, "finish_reason": t.finish_reason, "logprobs": None}],
        "usage": _chat_usage(t),
    }


def _chat_stream(t: ResolvedTurn, include_usage: bool) -> _Raw:
    base = {"id": t.response_id, "object": "chat.completion.chunk", "created": 0, "model": t.model}

    def chunk(delta: Json, finish: str | None = None) -> tuple[None, Json]:
        return None, {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": finish, "logprobs": None}]}

    events: list[tuple[str | None, object]] = [chunk({"role": "assistant", "content": ""})]
    if t.text:
        events.append(chunk({"content": t.text}))
    for index, c in enumerate(t.calls):
        first = {"index": index, "id": c.id, "type": "function", "function": {"name": c.name, "arguments": ""}}
        events.append(chunk({"tool_calls": [first]}))
        events.append(chunk({"tool_calls": [{"index": index, "function": {"arguments": _args_text(c)}}]}))
    events.append(chunk({}, t.finish_reason))
    if include_usage:
        events.append((None, {**base, "choices": [], "usage": _chat_usage(t)}))
    return _sse(events, done=True)


# ---------------------------------------------------------------- OpenAI Responses


def _responses_output(t: ResolvedTurn) -> list[Json]:
    out: list[Json] = []
    if t.text:
        out.append({
            "type": "message", "id": f"msg_{t.response_id}", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": t.text, "annotations": []}],
        })  # fmt: skip
    for k, c in enumerate(t.calls):
        out.append({
            "type": "function_call", "id": f"fc_{t.response_id}_{k + 1}", "call_id": c.id, "name": c.name,
            "arguments": _args_text(c), "status": "completed",
        })  # fmt: skip
    return out


def openai_response(t: ResolvedTurn, status: str = "completed") -> Json:
    """A full Responses API ``response`` for a served turn."""
    return {
        "id": t.response_id,
        "object": "response",
        "created_at": 0,
        "model": t.model,
        "status": status,
        "output": _responses_output(t) if status == "completed" else [],
        "parallel_tool_calls": True,
        "tool_choice": "auto",
        "tools": [],
        "incomplete_details": None,
        "error": None,
        "usage": {
            "input_tokens": t.usage["input_tokens"],
            "output_tokens": t.usage["output_tokens"],
            "total_tokens": t.usage["input_tokens"] + t.usage["output_tokens"],
            "input_tokens_details": {"cached_tokens": t.usage.get("cache_read_tokens", 0)},
            "output_tokens_details": {"reasoning_tokens": 0},
        },
    }


def _responses_stream(t: ResolvedTurn) -> _Raw:
    seq = 0
    events: list[tuple[str | None, object]] = []

    def ev(type_: str, **fields: object) -> None:
        nonlocal seq
        events.append((type_, {"type": type_, "sequence_number": seq, **fields}))
        seq += 1

    ev("response.created", response=openai_response(t, "in_progress"))
    for output_index, item in enumerate(_responses_output(t)):
        if item["type"] == "message":
            ev(
                "response.output_item.added",
                output_index=output_index,
                item={**item, "status": "in_progress", "content": []},
            )
            text = item["content"][0]["text"]
            at: Json = {"output_index": output_index, "item_id": item["id"], "content_index": 0}
            ev("response.content_part.added", **at, part={"type": "output_text", "text": "", "annotations": []})
            ev("response.output_text.delta", **at, delta=text)
            ev("response.output_text.done", **at, text=text)
            ev("response.content_part.done", **at, part={"type": "output_text", "text": text, "annotations": []})
        else:
            ev("response.output_item.added", output_index=output_index, item={**item, "arguments": ""})
            ev(
                "response.function_call_arguments.delta",
                output_index=output_index,
                item_id=item["id"],
                delta=item["arguments"],
            )
            ev(
                "response.function_call_arguments.done",
                output_index=output_index,
                item_id=item["id"],
                arguments=item["arguments"],
            )
        ev("response.output_item.done", output_index=output_index, item=item)
    ev("response.completed", response=openai_response(t))
    return _sse(events)


# ---------------------------------------------------------------- the handler


def script_handler(script: Script, mod: Any = httpx) -> Any:
    """An httpx handler serving the script as the Anthropic and OpenAI HTTP APIs: ``POST .../messages``,
    ``.../chat/completions`` and ``.../responses``. Anything else is a 404 naming the path."""
    from .testing import ScriptRequest  # noqa: PLC0415 - testing imports this module

    def handle(request: Any) -> Any:
        raw = route(request)
        return mod.Response(raw.status, headers={"content-type": raw.content_type}, content=raw.body)

    def route(request: Any) -> _Raw:
        path = request.url.path
        try:
            body = obj(json.loads(request.content or b"{}"))
        except ValueError:
            body = {}
        stream = body.get("stream") is True

        def req(messages: object) -> ScriptRequest:
            msgs: list[Any] = (
                [] if messages is None else arr(messages) or ([] if isinstance(messages, list) else [messages])
            )
            return ScriptRequest(messages=msgs, tools=_tool_names(body.get("tools")), model=body.get("model"), raw=body)

        try:
            if path.endswith("/messages"):
                t = script.next(req(body.get("messages")))
                return _anthropic_stream(t) if stream else _json(anthropic_message(t))
            if path.endswith("/chat/completions"):
                t = script.next(req(body.get("messages")))
                include = obj(body.get("stream_options")).get("include_usage") is True
                return _chat_stream(t, include) if stream else _json(chat_completion(t))
            if path.endswith("/responses"):
                t = script.next(req(body.get("input")))
                return _responses_stream(t) if stream else _json(openai_response(t))
        except ViewportEvalsError as err:
            return _json({"type": "error", "error": {"type": "invalid_request_error", "message": err.message}}, 400)
        return _json(
            {"type": "error", "error": {"type": "not_found_error", "message": f"fake: no route for {path}"}}, 404
        )

    return handle


_FORBIDDEN = {
    "type": "error",
    "error": {"type": "permission_error", "message": "the script server answers only a loopback Host naming its port"},
}


class ScriptServer:
    """Serves a Script over real HTTP on 127.0.0.1, for clients that cannot take a transport (a CLI child process
    such as the Claude Agent SDK's) and for record and replay tests that must go through the network layer.
    Use as a context manager, or call ``close()``.

    A request must name the server by a loopback Host (``127.0.0.1:<port>`` or ``localhost:<port>``), as the replay
    proxy requires, so a DNS-rebinding page cannot drive it. There is no path token: recorded paths stay the same
    across runs, so another local process can still call it while it runs (CHANGELOG known limits). TypeScript's
    ``serveScript`` matches."""

    def __init__(self, script: Script, env: dict[str, str] | None = None) -> None:
        import threading  # noqa: PLC0415
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: PLC0415

        handle = script_handler(script)

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def _serve(self) -> None:
                port = cast("tuple[str, int]", self.server.server_address)[1]
                host = (self.headers.get("host") or "").lower()
                if host not in (f"127.0.0.1:{port}", f"localhost:{port}"):
                    data = json.dumps(_FORBIDDEN).encode()
                    self.send_response(403)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                n = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(n) if n else b""
                request = httpx.Request(self.command, f"http://127.0.0.1{self.path}", content=body)
                response = handle(request)
                data = response.content
                self.send_response(response.status_code)
                self.send_header("content-type", response.headers.get("content-type", "application/json"))
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_POST = _serve
            do_GET = _serve

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        """Use as ``ANTHROPIC_BASE_URL``, or as ``base_url`` (add ``/v1`` for OpenAI)."""
        self.env = {"ANTHROPIC_BASE_URL": self.url, **(env or {})}

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def __enter__(self) -> ScriptServer:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()
