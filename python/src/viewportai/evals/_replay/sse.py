"""Server-sent events: parse a recorded stream into events, and write events back as wire chunks."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ._types import SseEvent

_LINE_BREAK = re.compile(r"\r\n|\r|\n")


def parse_sse(text: str) -> list[SseEvent]:
    """Parse an SSE body per the HTML spec's field rules.

    Only ``event`` and ``data`` are kept; ``id``, ``retry`` and comments are dropped. A block with neither field
    is skipped.
    """
    events: list[SseEvent] = []
    event: str | None = None
    data: list[str] | None = None

    def flush() -> None:
        nonlocal event, data
        if event is not None or data is not None:
            e: SseEvent = {}
            if event is not None:
                e["event"] = event
            if data is not None:
                e["data"] = "\n".join(data)
            events.append(e)
        event = None
        data = None

    for line in _LINE_BREAK.split(text):
        if line == "":
            flush()
            continue
        if line.startswith(":"):
            continue
        field, colon, value = line.partition(":")
        if colon and value.startswith(" "):
            value = value[1:]
        if field == "event":
            event = value
        elif field == "data":
            if data is None:
                data = []
            data.append(value)
    flush()
    return events


def format_sse_event(e: SseEvent) -> str:
    """One SSE event as wire text, terminated by a blank line."""
    out = f"event: {e['event']}\n" if "event" in e else ""
    if "data" in e:
        out += "".join(f"data: {line}\n" for line in e["data"].split("\n"))
    return out + "\n"
