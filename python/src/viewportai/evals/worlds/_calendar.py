"""``calendar``: one person's calendar. Same state shape and tool semantics as ``ts/src/worlds/calendar.ts``::

    {"events": {"E-1": {"id", "title", "start", "end", "attendees": [str], "status": "confirmed" | "cancelled"}}}

Times are UTC strings, ``2026-03-02T09:00:00Z`` (input may omit the seconds; state always has them). Intervals are
half open, so a 09:00 to 09:30 event and a 09:30 to 10:00 event do not overlap. Confirmed events may not overlap;
cancelled ones keep their slot in the state but block nothing. Seeded times must use the same format.
"""

from __future__ import annotations

import calendar as _cal
import datetime as _dt
import json
import re
from dataclasses import dataclass
from typing import Any

from .._errors import ViewportEvalsError
from .._world import World, WorldError
from ._util import check_email, need, next_id, quote, sorted_by_id, unique

State = dict[str, Any]
Args = dict[str, Any]

_TIME = re.compile(r"([1-9]\d{3})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z", re.ASCII)


@dataclass(frozen=True, slots=True)
class _Time:
    text: str
    at: int
    """Seconds since the epoch."""


def _read_time(value: str) -> _Time | None:
    m = _TIME.fullmatch(value)
    if not m:
        return None
    y, mo, d, h, mi = m.group(1, 2, 3, 4, 5)
    s = m.group(6) or "00"
    try:
        _dt.datetime(int(y), int(mo), int(d), int(h), int(mi), int(s))
    except ValueError:
        return None
    at = _cal.timegm((int(y), int(mo), int(d), int(h), int(mi), int(s), 0, 0, 0))
    return _Time(f"{y}-{mo}-{d}T{h}:{mi}:{s}Z", at)


def _arg_time(value: str, field: str) -> _Time:
    t = _read_time(value)
    if t is None:
        raise WorldError(
            "invalid_argument", f"{field} must be a UTC time like 2026-03-02T09:00:00Z, got {quote(value)}"
        )
    return t


def _stored_time(e: dict[str, Any], field: str) -> _Time:
    """A stored time. A bad one is a bad seed, not the model's mistake, so it is a fault."""
    value = e[field]
    t = _read_time(value) if isinstance(value, str) else None
    if t is None:
        shown = json.dumps(value, ensure_ascii=False)
        raise ViewportEvalsError(
            "evals.world_invalid",
            f"event {e['id']} has {field} {shown}; seed times must look like 2026-03-02T09:00:00Z",
        )
    return t


def _window(start: str, end: str, names: tuple[str, str]) -> tuple[_Time, _Time]:
    a = _arg_time(start, names[0])
    b = _arg_time(end, names[1])
    if b.at <= a.at:
        raise WorldError("invalid_argument", f"{names[1]} must be after {names[0]}")
    return a, b


@dataclass(frozen=True, slots=True)
class _Span:
    event: dict[str, Any]
    start: _Time
    end: _Time


def _busy(state: State, start: _Time, end: _Time, except_id: str | None = None) -> list[_Span]:
    """Confirmed events overlapping [start, end), by start time, then id."""
    spans = [
        _Span(e, _stored_time(e, "start"), _stored_time(e, "end"))
        for e in sorted_by_id(state["events"])
        if e["status"] == "confirmed" and e["id"] != except_id
    ]
    return sorted((s for s in spans if s.start.at < end.at and s.end.at > start.at), key=lambda s: s.start.at)


def _no_conflict(state: State, start: _Time, end: _Time, except_id: str | None = None) -> None:
    clash = _busy(state, start, end, except_id)
    if clash:
        e = clash[0].event
        raise WorldError("conflict", f"overlaps {e['id']} {quote(e['title'])} ({e['start']} to {e['end']})")


_ID = {"type": "string", "minLength": 1}
_TIME_ARG = {"type": "string", "minLength": 1}

calendar = World("calendar", {"events": {}}, description="One person's calendar: confirmed events never overlap.")


@calendar.tool(
    description="List confirmed events that overlap [from, to), by start time.",
    input_schema={
        "type": "object",
        "properties": {"from": _TIME_ARG, "to": _TIME_ARG},
        "required": ["from", "to"],
        "additionalProperties": False,
    },
)
def list_events(state: State, args: Args) -> Any:
    a, b = _window(args["from"], args["to"], ("from", "to"))
    return {"events": [s.event for s in _busy(state, a, b)]}


@calendar.tool(
    description="Free intervals in [from, to) at least duration_minutes long, in time order.",
    input_schema={
        "type": "object",
        "properties": {
            "from": _TIME_ARG,
            "to": _TIME_ARG,
            "duration_minutes": {"type": "integer", "minimum": 1, "maximum": 1440},
        },
        "required": ["from", "to", "duration_minutes"],
        "additionalProperties": False,
    },
)
def find_free_slots(state: State, args: Args) -> Any:
    a, b = _window(args["from"], args["to"], ("from", "to"))
    length = int(args["duration_minutes"]) * 60
    slots: list[dict[str, str]] = []
    cursor = a
    for s in _busy(state, a, b):
        if s.start.at - cursor.at >= length:
            slots.append({"start": cursor.text, "end": s.start.text})
        if s.end.at > cursor.at:
            cursor = s.end
    if b.at - cursor.at >= length:
        slots.append({"start": cursor.text, "end": b.text})
    return {"slots": slots}


@calendar.tool(
    description="Create a confirmed event. Fails with conflict when it overlaps a confirmed event.",
    input_schema={
        "type": "object",
        "properties": {
            "title": {"type": "string", "minLength": 1},
            "start": _TIME_ARG,
            "end": _TIME_ARG,
            "attendees": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["title", "start", "end"],
        "additionalProperties": False,
    },
)
def create_event(state: State, args: Args) -> Any:
    a, b = _window(args["start"], args["end"], ("start", "end"))
    attendees: list[str] = args.get("attendees", [])
    for x in attendees:
        check_email(x, "attendee")
    _no_conflict(state, a, b)
    e = {
        "id": next_id("E-", state["events"]),
        "title": args["title"],
        "start": a.text,
        "end": b.text,
        "attendees": unique(attendees),
        "status": "confirmed",
    }
    state["events"][e["id"]] = e
    return e


@calendar.tool(
    description="Move a confirmed event to a new time. Fails with conflict when the new time is taken.",
    input_schema={
        "type": "object",
        "properties": {"event_id": _ID, "start": _TIME_ARG, "end": _TIME_ARG},
        "required": ["event_id", "start", "end"],
        "additionalProperties": False,
    },
)
def reschedule_event(state: State, args: Args) -> Any:
    e = need(state["events"], args["event_id"], "event")
    if e["status"] == "cancelled":
        raise WorldError("invalid_state", f"event {e['id']} is cancelled")
    a, b = _window(args["start"], args["end"], ("start", "end"))
    _no_conflict(state, a, b, e["id"])
    e["start"] = a.text
    e["end"] = b.text
    return e


@calendar.tool(
    description="Cancel an event. It stays in the calendar as cancelled and frees its time.",
    input_schema={
        "type": "object",
        "properties": {"event_id": _ID},
        "required": ["event_id"],
        "additionalProperties": False,
    },
)
def cancel_event(state: State, args: Args) -> Any:
    e = need(state["events"], args["event_id"], "event")
    if e["status"] == "cancelled":
        raise WorldError("invalid_state", f"event {e['id']} is already cancelled")
    e["status"] = "cancelled"
    return e


calendar.freeze()
