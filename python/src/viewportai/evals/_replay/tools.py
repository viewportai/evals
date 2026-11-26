"""Tool stubs for ``replay: {tools: recorded}``: tool calls are served from a recorded trajectory (an imported
production trace) instead of running, matched by tool name plus canonical arguments, in recorded order.

.. code-block:: python

    from viewportai.evals import stub_tools

    tools = stub_tools([lookup_order, issue_refund])   # served from the trace inside a case run

Serving happens in a core tool middleware, inside the tool's recording span: the call is still recorded (with the
served result) and HITL gates around the tool still run. World tools are stubbed automatically; other tools are
served once wrapped with ``stub_tools``. Until core has a scope-level tool server (requested in
``_work/core-requests.md``), a tool that is not wrapped runs for real. Twin of ts/src/replay/tools.ts.
"""

from __future__ import annotations

import re
from contextvars import ContextVar, Token
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, TypeVar, cast

from viewportai.core import Tool, ToolCall, ToolNext, canonical_json, tool_middleware, wrap_tool

from .._errors import ViewportEvalsError

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping, Sequence

OnMiss = Literal["error", "world", "live"]
"""What a call the recording never made does: fail it (default), run the world's tool, or run the real tool."""


class RecordedToolError(Exception):
    """A recorded tool error served again. Raised as a subclass named after the recorded type, so core records the
    same ``ErrorInfo`` (a class name is the type core reports)."""


def _recorded_error(error_type: str, message: str) -> RecordedToolError:
    cls: type[RecordedToolError] = type(error_type, (RecordedToolError,), {})
    return cls(message)


@dataclass(slots=True)
class ToolMiss:
    """A tool call that was not in the recording, and how it was handled."""

    tool_name: str
    args: object
    handled: OnMiss


@dataclass(slots=True)
class _Recorded:
    key: str
    name: str = ""
    args: object = None
    masked: bool = False
    """The recorded args hold a secret marker, so they also match by wildcard (see ``matches_masked``)."""
    result: object = None
    error: Mapping[str, Any] | None = None
    used: bool = False


def _key(name: str, args: object) -> str:
    return f"{name}\0{canonical_json({} if args is None else args)}"


_SECRET_MARKER = re.compile(r"\[redacted hmac:[0-9a-f]{12}\]")
"""Core's marker for a ``writeOnly`` argument in a recorded tool call."""


def _holds_marker(v: object) -> bool:
    if isinstance(v, str):
        return _SECRET_MARKER.fullmatch(v) is not None
    if isinstance(v, list):
        return any(_holds_marker(x) for x in cast("list[object]", v))
    if isinstance(v, dict):
        return any(_holds_marker(x) for x in cast("dict[str, object]", v).values())
    return False


def matches_masked(recorded: object, live: object) -> bool:
    """Whether live arguments match recorded ones in which secrets were masked.

    A marker matches any present live value at its position: the HMAC key is random per process unless
    VIEWPORT_REDACT_KEY is set, and derived per tenant, so a live value cannot be masked the same way reliably.
    Everything else must be equal. Same rule as the TS twin.
    """
    if isinstance(recorded, str) and _SECRET_MARKER.fullmatch(recorded):
        return live is not None
    if isinstance(recorded, list):
        rl = cast("list[object]", recorded)
        if not isinstance(live, list):
            return False
        ll = cast("list[object]", live)
        return len(ll) == len(rl) and all(matches_masked(r, x) for r, x in zip(rl, ll, strict=True))
    if isinstance(recorded, dict):
        rd = cast("dict[str, object]", recorded)
        if not isinstance(live, dict):
            return False
        ld = cast("dict[str, object]", live)
        return set(rd) == set(ld) and all(matches_masked(rd[k], ld[k]) for k in rd)
    return canonical_json(recorded) == canonical_json(live)


@dataclass
class ToolServer:
    """Serves tool results from a recorded trajectory. Each recorded ``tool_call`` serves once; identical calls serve
    in recorded order. ``world_tool`` resolves a tool by name for ``on_miss: world``."""

    recording: Mapping[str, Any]
    on_miss: OnMiss = "error"
    world_tool: Callable[[str], Tool[Any] | None] = lambda _name: None
    misses: list[ToolMiss] = field(default_factory=list[ToolMiss])
    _calls: list[_Recorded] = field(default_factory=list[_Recorded])

    def __post_init__(self) -> None:
        events: list[Any] = list(self.recording.get("events") or [])
        for raw in events:
            e: dict[str, Any] = cast("dict[str, Any]", raw) if isinstance(raw, dict) else {}
            if e.get("type") == "tool_call":
                err: dict[str, Any] | None = (
                    cast("dict[str, Any]", e["error"]) if isinstance(e.get("error"), dict) else None
                )
                self._calls.append(
                    _Recorded(
                        key=_key(str(e.get("tool_name")), e.get("args")),
                        name=str(e.get("tool_name")),
                        args={} if e.get("args") is None else e.get("args"),
                        masked=_holds_marker(e.get("args")),
                        result=None if err else e.get("result"),
                        error=err,
                    )
                )

    def take(self, name: str, args: object) -> _Recorded | None:
        """The next unused recorded call with this name and arguments, or None."""
        key = _key(name, args)
        live: object = {} if args is None else args
        for c in self._calls:
            if not c.used and (c.key == key or (c.masked and c.name == name and matches_masked(c.args, live))):
                c.used = True
                return c
        return None

    @property
    def unused(self) -> int:
        """Recorded calls the run never made."""
        return sum(1 for c in self._calls if not c.used)

    async def serve(self, tool: Tool[Any], args: object, run: Callable[[], Awaitable[object]]) -> object:
        """Serve one call: a recorded outcome, else the miss policy. ``run`` runs the tool itself."""
        hit = self.take(tool.name, args)
        if hit is not None:
            if hit.error is not None:
                raise _recorded_error(str(hit.error.get("type")), str(hit.error.get("message")))
            return hit.result
        self.misses.append(ToolMiss(tool.name, args, self.on_miss))
        if self.on_miss == "live":
            return await run()
        if self.on_miss == "world":
            w = self.world_tool(tool.name)
            if w is tool:
                return await run()
            if w is not None:
                token = _SERVER.set(None)
                try:
                    return await w.execute(args)
                finally:
                    _SERVER.reset(token)
        why = "; no world has a tool by that name" if self.on_miss == "world" else ""
        raise ViewportEvalsError(
            "evals.replay_tool_miss",
            f"{tool.name}({canonical_json({} if args is None else args)}) is not in the recording{why}. "
            "Set replay.on_miss to world or live to run it",
        )


_SERVER: ContextVar[ToolServer | None] = ContextVar("viewportai_evals_tool_server", default=None)


class tool_server:
    """Serve every stubbed tool called inside the block from ``server``."""

    def __init__(self, server: ToolServer) -> None:
        self._server = server
        self._token: Token[ToolServer | None] | None = None

    def __enter__(self) -> ToolServer:
        self._token = _SERVER.set(self._server)
        return self._server

    def __exit__(self, *exc: object) -> None:
        if self._token is not None:
            _SERVER.reset(self._token)
            self._token = None


def current_tool_server() -> ToolServer | None:
    return _SERVER.get()


@tool_middleware
async def replay_tools_middleware(call: ToolCall, next: ToolNext) -> object:
    """Serves from the scope's server; runs the tool when there is none."""
    server = _SERVER.get()
    if server is None:
        return await next()
    return await server.serve(call.tool, call.args, next)


T = TypeVar("T", bound=Tool[Any])
_STUBBED = "__viewportai_evals_stubbed__"


def stub_tool(tool: T) -> T:
    """A tool served from the recording inside a ``replay: {tools: recorded}`` run; outside one it runs as usual."""
    if getattr(tool, _STUBBED, False):
        return tool
    out = wrap_tool(tool, replay_tools_middleware)
    object.__setattr__(out, _STUBBED, True)
    return cast("T", out)


def stub_tools(tools: Sequence[T]) -> list[T]:
    """``stub_tool`` for each tool."""
    return [stub_tool(t) for t in tools]
