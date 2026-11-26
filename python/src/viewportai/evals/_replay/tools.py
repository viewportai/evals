"""Recorded tool results for ``replay: {tools: recorded}``: tool calls are served from a recorded trajectory (an
imported production trace) instead of running, matched by tool name plus canonical arguments, in recorded order.

.. code-block:: python

    from viewportai.core import tool_server
    from viewportai.evals import RecordedTools

    recorded = RecordedTools(imported_trajectory)
    with tool_server(recorded.serve):   # what the runner does for the case
        agent.run(prompt)

``serve`` is a core tool server: core asks it where the tool body would run, after argument validation and inside
every middleware and the recording span. So any core-recorded tool (``@tool``, ``wrap_tool``, world tools,
adapter-wrapped tools) is served, HITL gates still decide first, and a served call records as an ordinary
``tool_call`` with the span attribute ``viewport.tool.served``. Twin of ts/src/replay/tools.ts.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, cast

from viewportai.core import canonical_json

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping


OnMiss = Literal["error", "world", "live"]
"""What a call the recording never made does: fail it (default), run the world's tool, or run the real tool."""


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
class RecordedTools:
    """Serves tool results from a recorded trajectory. Each recorded ``tool_call`` serves once; identical calls serve
    in recorded order. A call the recording never made follows ``on_miss``: ``error`` answers
    ``evals.replay_tool_miss``, ``live`` runs the tool, and ``world`` runs it when a declared world has a tool of that
    name (``world_has``; the runner points it at the run's worlds), else answers the miss."""

    recording: Mapping[str, Any]
    on_miss: OnMiss = "error"
    world_has: Callable[[str], bool] = lambda _name: False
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

    def serve(self, call: Mapping[str, Any]) -> dict[str, Any] | None:
        """The core tool server: a recorded outcome, else the miss policy (``None`` runs the tool)."""
        name, args = str(call["tool_name"]), call.get("args")
        hit = self.take(name, args)
        if hit is not None:
            return {"error": dict(hit.error)} if hit.error is not None else {"result": hit.result}
        self.misses.append(ToolMiss(name, args, self.on_miss))
        if self.on_miss == "live" or (self.on_miss == "world" and self.world_has(name)):
            return None
        why = "; no world has a tool by that name" if self.on_miss == "world" else ""
        message = (
            f"{name}({canonical_json({} if args is None else args)}) is not in the recording{why}. "
            "Set replay.on_miss to world or live to run it"
        )
        return {"error": {"type": "evals.replay_tool_miss", "message": message}}
