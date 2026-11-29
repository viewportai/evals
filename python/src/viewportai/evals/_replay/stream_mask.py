"""Masking for a stored SSE stream.

A provider streams text and tool arguments as small deltas, so a credential the model repeats (say, after a prompt
injection) can arrive in 4-character pieces that no single event's ``data`` matches. Before the per-event masking,
the deltas of each content block are joined; when the joined text holds a credential, that block is stored merged:
its first delta carries the whole masked text and the later deltas are emptied, so no event, alone or joined, holds
the secret, and replay still serves a stream the SDKs accept. The TypeScript twin is ``replay/stream-mask.ts``;
spec/conformance/replay/storage.yaml pins both.

Content blocks:

- Anthropic Messages: ``content_block_delta`` per ``index``, its ``text``, ``partial_json`` or ``thinking``.
- OpenAI Chat Completions: per choice, ``delta.content``, ``delta.refusal``, ``delta.reasoning_content``, and
  ``delta.tool_calls[].function.arguments`` per tool call ``index``.
- OpenAI Responses: every ``response.*.delta`` event with a string ``delta``, per event type, item and part.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, cast

from .key import stable_json
from .normalize import mask_secrets, parse_json

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from ._types import SseEvent
    from .key import JsonValue

_Obj = dict[str, "JsonValue"]


@dataclass(slots=True)
class _Piece:
    event: int
    holder: _Obj
    field: str
    scrub: Callable[[], None]
    """Drops per-token copies of the text (logprobs) from a rewritten event."""


def _part(value: object) -> str:
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, int | float):
        return stable_json(value)
    return value if isinstance(value, str) else ""


def _noop() -> None:
    return None


def _scrub_logprobs(event: _Obj) -> Callable[[], None]:
    def scrub() -> None:
        if isinstance(event.get("logprobs"), list):
            event["logprobs"] = []

    return scrub


def _scrub_choice(choice: _Obj) -> Callable[[], None]:
    def scrub() -> None:
        if isinstance(choice.get("logprobs"), dict):
            choice["logprobs"] = None

    return scrub


def _collect(event: _Obj, push: Callable[[str, _Obj, str, Callable[[], None]], None]) -> None:
    """Every text piece in one parsed event, with the content block it belongs to."""
    kind = event.get("type")
    delta = event.get("delta")
    if kind == "content_block_delta" and isinstance(delta, dict):
        for field in ("text", "partial_json", "thinking"):
            if isinstance(delta.get(field), str):
                push(f"anthropic:{_part(event.get('index'))}:{field}", delta, field, _noop)
        return
    if isinstance(kind, str) and kind.endswith(".delta") and isinstance(delta, str):
        names = ("item_id", "output_index", "content_index", "summary_index")
        block = ":".join([kind, *(_part(event.get(n)) for n in names)])
        push(f"responses:{block}", event, "delta", _scrub_logprobs(event))
        return
    choices = event.get("choices")
    if isinstance(choices, list):
        _collect_chat(choices, push)


def _collect_chat(choices: list[JsonValue], push: Callable[[str, _Obj, str, Callable[[], None]], None]) -> None:
    for choice in choices:
        if not isinstance(choice, dict) or not isinstance(choice.get("delta"), dict):
            continue
        d = cast("_Obj", choice["delta"])
        index = _part(choice.get("index"))
        scrub = _scrub_choice(choice)
        for field in ("content", "refusal", "reasoning_content"):
            if isinstance(d.get(field), str):
                push(f"chat:{index}:{field}", d, field, scrub)
        calls = d.get("tool_calls")
        if not isinstance(calls, list):
            continue
        for call in calls:
            if not isinstance(call, dict):
                continue
            fn = call.get("function")
            if isinstance(fn, dict) and isinstance(fn.get("arguments"), str):
                push(f"chat:{index}:tool:{_part(call.get('index'))}", fn, "arguments", scrub)


def mask_stream_events(events: Sequence[SseEvent]) -> list[SseEvent]:
    """The events of a stored stream, masked per content block and then per event. The input is not mutated."""
    parsed: list[_Obj | None] = []
    for e in events:
        value: JsonValue = None
        if "data" in e:
            ok, value = parse_json(e["data"])
            if not ok:
                value = None
        parsed.append(value if isinstance(value, dict) else None)
    blocks: dict[str, list[_Piece]] = {}
    for index, event in enumerate(parsed):
        if event is None:
            continue

        def push(block: str, holder: _Obj, field: str, scrub: Callable[[], None], index: int = index) -> None:
            blocks.setdefault(block, []).append(_Piece(index, holder, field, scrub))

        _collect(event, push)
    rewritten: set[int] = set()
    for pieces in blocks.values():
        joined = "".join(cast("str", p.holder[p.field]) for p in pieces)
        masked = mask_secrets(joined)
        if masked == joined:
            continue
        for i, p in enumerate(pieces):
            p.holder[p.field] = masked if i == 0 else ""
            p.scrub()
            rewritten.add(p.event)
    out: list[SseEvent] = []
    for i, e in enumerate(events):
        copy = cast("SseEvent", dict(e))
        if i in rewritten:
            copy["data"] = stable_json(parsed[i])
        if "data" in copy:
            copy["data"] = mask_secrets(copy["data"])
        out.append(copy)
    return out
