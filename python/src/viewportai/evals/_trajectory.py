"""Read-only views over a trajectory (plain JSON data) that assertions need. Same semantics as ts/src/trajectory.ts."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast

from viewportai.core import to_json_value

Json = Mapping[str, Any]


def as_json(trajectory: object) -> dict[str, Any]:
    """A trajectory as plain JSON data: core ``Trajectory`` models are dumped by alias (unset fields left out)."""
    value = to_json_value(trajectory)
    if not isinstance(value, dict) or not isinstance(cast("dict[str, Any]", value).get("events"), list):
        raise TypeError("expected a trajectory: a mapping with an `events` list")
    return cast("dict[str, Any]", value)


def events(t: Json) -> Sequence[Json]:
    evs: Sequence[Json] = t.get("events") or []
    return evs


def events_of(t: Json, type_: str) -> list[Json]:
    return [e for e in events(t) if e.get("type") == type_]


def tool_calls(t: Json) -> list[Json]:
    return events_of(t, "tool_call")


def model_calls(t: Json) -> list[Json]:
    return events_of(t, "model_call")


def tool_names(t: Json) -> list[str]:
    return [str(c.get("tool_name")) for c in tool_calls(t)]


def loaded_skills(t: Json) -> list[Json]:
    """Skill loads that actually loaded (``status`` absent or ``loaded``)."""
    return [s for s in events_of(t, "skill_load") if s.get("status") in (None, "loaded")]


def failed(e: Json) -> bool:
    return e.get("error") is not None


def agent_subtree(t: Json, name: str) -> set[int]:
    """Indices of every event that descends (through ``parent_id``) from an ``agent`` event named ``name``."""
    evs = events(t)
    parent_of: dict[str, str | None] = {}
    for e in evs:
        if e.get("id") is not None:
            parent_of[e["id"]] = e.get("parent_id")
    roots = {e["id"] for e in evs if e.get("type") == "agent" and e.get("name") == name and e.get("id") is not None}
    memo: dict[str, bool] = {}

    def under(id_: str | None) -> bool:
        seen: list[str] = []
        result = False
        while id_ is not None:
            if id_ in roots:
                result = True
                break
            if id_ in memo:
                result = memo[id_]
                break
            if id_ in seen:
                break
            seen.append(id_)
            id_ = parent_of.get(id_)
        for s in seen:
            memo[s] = result
        return result

    return {i for i, e in enumerate(evs) if under(e.get("parent_id"))}


def agent_ran(t: Json, name: str) -> bool:
    return any(e.get("type") == "agent" and e.get("name") == name for e in events(t))


def within(t: Json, name: str) -> dict[str, Any]:
    """The part of a trajectory produced under agent ``name``, with that agent's last output and error."""
    keep = agent_subtree(t, name)
    sub: dict[str, Any] = {"events": [e for i, e in enumerate(events(t)) if i in keep]}
    agents = [e for e in events(t) if e.get("type") == "agent" and e.get("name") == name]
    if agents:
        last = agents[-1]
        if "output" in last:
            sub["output"] = last["output"]
        if last.get("error") is not None:
            sub["error"] = last["error"]
    return sub


@dataclass(frozen=True, slots=True)
class TokenTotals:
    input_tokens: int
    output_tokens: int
    tokens: int


def token_totals(t: Json) -> TokenTotals:
    inp = out = 0
    for m in model_calls(t):
        u: Json = m.get("usage") or {}
        inp += u.get("input_tokens") or 0
        out += u.get("output_tokens") or 0
    return TokenTotals(inp, out, inp + out)


def latency_ms(t: Json) -> float:
    """Wall clock when recorded, else the sum of top-level event latencies, else 0."""
    lat = t.get("latency_ms")
    if isinstance(lat, (int, float)) and not isinstance(lat, bool):
        return lat
    top: float | None = None
    for e in events(t):
        el = e.get("latency_ms")
        if "parent_id" not in e and isinstance(el, (int, float)) and not isinstance(el, bool):
            top = (top or 0) + el
    return top if top is not None else 0


# ---------------------------------------------------------------- approvals and gated actions

_DECISION_STATUS = {"allow": "allowed", "deny": "denied", "ask": "pending"}


def approval_status(a: Json) -> str:
    """An approval event's status; a policy-only event carries just a decision (``allow`` is ``allowed``)."""
    status = a.get("status")
    if isinstance(status, str):
        return status
    decision = a.get("decision")
    return _DECISION_STATUS.get(decision, "pending") if isinstance(decision, str) else "pending"


@dataclass(slots=True)
class ApprovalRequest:
    """One human approval: its tool, its latest status and the event that carries it."""

    tool_name: str
    status: str
    """The latest event's status (``pending`` then ``approved`` reads ``approved``)."""
    index: int
    """Index of its first event in ``trajectory["events"]``."""
    event: Json
    """Its latest event."""


def approval_requests(t: Json) -> list[ApprovalRequest]:
    """Human approvals: ``decision: ask`` events with a tool name, once per ``approval_id`` (an event without one counts
    on its own). HITL may emit ``pending`` at suspension and the terminal event later, both with the same id."""
    out: list[ApprovalRequest] = []
    by_id: dict[str, ApprovalRequest] = {}
    for index, a in enumerate(events(t)):
        if a.get("type") != "approval" or a.get("decision") != "ask" or not isinstance(a.get("tool_name"), str):
            continue
        aid = a.get("approval_id")
        prev = by_id.get(aid) if isinstance(aid, str) else None
        if prev is not None:
            prev.status = approval_status(a)
            prev.event = a
            continue
        r = ApprovalRequest(a["tool_name"], approval_status(a), index, a)
        out.append(r)
        if isinstance(aid, str):
            by_id[aid] = r
    return out


def gated_events(t: Json) -> list[Json]:
    """Every policy outcome: each approval event with a tool name (``allow``, ``ask`` and ``deny`` alike)."""
    return [a for a in events_of(t, "approval") if isinstance(a.get("tool_name"), str)]
