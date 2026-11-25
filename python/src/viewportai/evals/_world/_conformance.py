"""World vectors (spec/conformance/worlds): the diff, path formatting, pack descriptors and tool semantics, run the
same way in both languages. Mirrors ``ts/src/world/conformance.ts`` byte for byte."""

from __future__ import annotations

from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Final

from viewportai.core import ViewportError, deep_equal, emit, with_sink

from ..worlds import PACKS
from ._diff import apply_changes, diff_state
from ._paths import format_world_path, parse_world_path
from ._world import World, WorldError, world

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence


class Kaput(Exception):
    """The non-domain error ``append_then_crash`` raises."""


def _ledger() -> World:
    """``conformance/ledger``: tools that exercise rollback and faults (see the TypeScript twin)."""
    w = world("ledger", {"items": [], "count": 0})
    item = {"type": "object", "properties": {"item": {"type": "string"}}, "required": ["item"]}

    @w.tool(input_schema=item)
    def append(state: dict[str, Any], args: dict[str, Any]) -> Any:
        state["items"].append(args["item"])
        state["count"] += 1
        return {"count": state["count"]}

    @w.tool(
        input_schema={
            "type": "object",
            "properties": {"item": {"type": "string"}, "code": {"type": "string"}},
            "required": ["item", "code"],
        }
    )
    def append_then_fail(state: dict[str, Any], args: dict[str, Any]) -> Any:
        state["items"].append(args["item"])
        raise WorldError(args["code"], f"refused {args['item']}")

    @w.tool(input_schema=item)
    def append_then_crash(state: dict[str, Any], args: dict[str, Any]) -> Any:
        state["items"].append(args["item"])
        raise Kaput(f"crashed on {args['item']}")

    @w.tool(input_schema={"type": "object"})
    def leak(state: dict[str, Any], args: dict[str, Any]) -> Any:
        state["count"] = float("nan")

    @w.tool(input_schema={"type": "object"})
    def clear(state: dict[str, Any], args: dict[str, Any]) -> Any:
        state["items"] = []

    @w.tool(input_schema={"type": "object"})
    def emit_inside(state: dict[str, Any], args: dict[str, Any]) -> Any:
        emit({"type": "note"})

    return w.freeze()


CONFORMANCE_WORLDS: Final[Mapping[str, World]] = MappingProxyType({"conformance/ledger": _ledger()})
"""Worlds only the conformance harness registers, next to the packs."""


def _resolve(use: str) -> World:
    w = CONFORMANCE_WORLDS.get(use) or PACKS.get(use)
    if w is None:
        raise KeyError(f"conformance: unknown world {use}")
    return w


def _error_of(err: BaseException) -> dict[str, str]:
    if isinstance(err, ViewportError):
        return {"type": err.code, "message": err.message}
    return {"type": type(err).__name__, "message": str(err)}


def _normalize_events(events: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    index = {e.get("id"): i for i, e in enumerate(events)}
    out: list[dict[str, Any]] = []
    for e in events:
        rest = {k: v for k, v in e.items() if k not in ("id", "started_at", "latency_ms")}
        for k in ("parent_id", "tool_call_id"):
            if k in rest:
                rest[k] = index.get(rest[k])
        out.append(rest)
    return out


def _path_view(p: str) -> dict[str, Any]:
    def view(r: list[Any] | str) -> Any:
        return {"error": r} if isinstance(r, str) else format_world_path(r)

    return {
        "path": p,
        "concrete": view(parse_world_path(p, concrete=True)),
        "pattern": view(parse_world_path(p, concrete=False)),
    }


async def run_world_vector(v: Mapping[str, Any]) -> Any:
    """The normalized output of one world vector."""
    if "diff" in v:
        before, after = v["diff"]["before"], v["diff"]["after"]
        changes = diff_state(before, after)
        ok, state = apply_changes(before, changes)
        return {"changes": changes, "replays": ok and deep_equal(state, after)}
    if "paths" in v:
        return [_path_view(p) for p in v["paths"]]
    if "descriptors" in v:
        w = _resolve(v["descriptors"])
        return {
            "name": w.name,
            "description": w.description,
            "invariants": list(w.invariants),
            "state": w.state,
            "tools": [
                {"name": t.name, "description": t.description, "input_schema": dict(t.input_schema)}
                for t in w.create().tools
            ],
        }
    spec = v.get("world")
    if spec is None:
        raise KeyError(f"conformance: world vector {v.get('name')} has nothing to run")
    inst = _resolve(spec["use"]).create(spec.get("seed"), name=spec.get("name"))
    events: list[dict[str, Any]] = []
    calls: list[dict[str, Any]] = []
    with with_sink(lambda e: events.append(e.model_dump(mode="json", exclude_unset=True))):
        steps: list[Mapping[str, Any]] = v.get("calls") or []
        for c in steps:
            try:
                calls.append({"result": await inst.tool(c["tool"]).execute(c.get("args") or {})})
            except Exception as err:
                calls.append({"error": _error_of(err)})
    end: dict[str, Any]
    try:
        end = {"state": inst.state, "changed": inst.changed}
    except ViewportError as err:
        end = {"error": _error_of(err)}
    faults = [{"tool": f["tool"], "error": f["error"]} for f in inst.faults]
    return {"calls": calls, "events": _normalize_events(events), "faults": faults, "end": end}
