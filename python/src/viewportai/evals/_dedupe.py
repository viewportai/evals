"""Dedupe model calls seen by more than one capture layer (DESIGN 9). Same rules as ts/src/trace/dedupe.ts.

Adapters mark their source in ``attributes["viewport.evals.source"]``: ``framework`` > ``client`` > ``spans``.
Events without a source rank as ``framework``. Matching is by ``response_id``; without one, a lower-level event
with the same model and token counts as an unmatched higher-level event is a duplicate.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Literal

SOURCE_ATTRIBUTE = "viewport.evals.source"
CaptureSource = Literal["framework", "client", "spans"]
_RANK: dict[str, int] = {"framework": 3, "client": 2, "spans": 1}

Ev = Mapping[str, Any]


def source_of(e: Ev) -> CaptureSource:
    attrs: Mapping[str, Any] = e.get("attributes") or {}
    s = attrs.get(SOURCE_ATTRIBUTE)
    return s if s in ("client", "spans", "framework") else "framework"


def _rank(e: Ev) -> int:
    return _RANK[source_of(e)]


def _fill_usage(into: Ev, src: Ev) -> dict[str, Any]:
    if src.get("usage") is None:
        return dict(into)
    return {**into, "usage": {**src["usage"], **(into.get("usage") or {})}}


def _same_counts(a: Ev, b: Ev) -> bool:
    ua: Ev = a.get("usage") or {}
    ub: Ev = b.get("usage") or {}
    return (
        a.get("model") == b.get("model")
        and (ua.get("input_tokens") or 0) == (ub.get("input_tokens") or 0)
        and (ua.get("output_tokens") or 0) == (ub.get("output_tokens") or 0)
    )


def dedupe_model_calls(events: Sequence[Ev]) -> list[Ev]:
    """Events with duplicate model calls removed. Order is preserved; the kept event takes the winner's position."""
    calls = [(e, i) for i, e in enumerate(events) if e.get("type") == "model_call"]
    if len(calls) < 2 or len({source_of(e) for e, _ in calls}) < 2:
        return list(events)
    drop: set[int] = set()
    replace: dict[int, Ev] = {}

    def current(i: int) -> Ev:
        return replace.get(i, events[i])

    by_id: dict[str, list[int]] = {}
    for e, i in calls:
        rid = e.get("response_id")
        if isinstance(rid, str):
            by_id.setdefault(rid, []).append(i)
    for group in by_id.values():
        if len(group) < 2 or len({source_of(events[i]) for i in group}) < 2:
            continue
        winner = group[0]
        for i in group[1:]:
            if _rank(events[i]) > _rank(events[winner]):
                winner = i
        for i in group:
            if i == winner or source_of(events[i]) == source_of(events[winner]):
                continue
            replace[winner] = _fill_usage(current(winner), events[i])
            drop.add(i)

    claimed: set[int] = set()
    for e, i in calls:
        if i in drop or source_of(e) == "framework":
            continue
        twin = next(
            (
                j
                for h, j in calls
                if j not in drop
                and j not in claimed
                and _rank(h) > _rank(e)
                and ("response_id" not in h or "response_id" not in e)
                and _same_counts(h, e)
            ),
            None,
        )
        if twin is None:
            continue
        claimed.add(twin)
        replace[twin] = _fill_usage(current(twin), e)
        drop.add(i)
    return [replace.get(i, e) for i, e in enumerate(events) if i not in drop]


def dedupe_tool_calls(events: Sequence[Ev]) -> list[Ev]:
    """Tool calls sharing a provider ``call_id`` from different sources: the higher-level event is kept and takes
    any field it lacks from the other."""
    by_id: dict[str, list[int]] = {}
    for i, e in enumerate(events):
        cid = e.get("call_id") if e.get("type") == "tool_call" else None
        if isinstance(cid, str):
            by_id.setdefault(cid, []).append(i)
    drop: set[int] = set()
    replace: dict[int, Ev] = {}
    for group in by_id.values():
        if len(group) < 2 or len({source_of(events[i]) for i in group}) < 2:
            continue
        winner = group[0]
        for i in group[1:]:
            if _rank(events[i]) > _rank(events[winner]):
                winner = i
        for i in group:
            if i == winner or source_of(events[i]) == source_of(events[winner]):
                continue
            replace[winner] = {**events[i], **replace.get(winner, events[winner])}
            drop.add(i)
    return [replace.get(i, e) for i, e in enumerate(events) if i not in drop]


def dedupe_events(events: Sequence[Ev]) -> list[Ev]:
    """Tool calls deduped by ``call_id``, then model calls by ``response_id`` or counts. What ``trace()`` applies."""
    return dedupe_model_calls(dedupe_tool_calls(events))
