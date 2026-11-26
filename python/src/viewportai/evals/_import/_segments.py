"""Trajectory segments: core trajectory store records and trajectory JSONL files, stitched with core's ``stitch``.
Same rules as ts/src/import/segments.ts."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from viewportai.core import iso_timestamp
from viewportai.core.store import TrajectoryRecord, stitch

from ._common import ImportedTrace, TraceFormat, obj, parse_timestamp, str_

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

_KINDS = frozenset({"segment", "start", "event", "end"})


def is_record(v: object) -> bool:
    o = obj(v)
    return o.get("kind") in _KINDS and isinstance(o.get("trajectory_id"), str) and isinstance(o.get("segment_id"), str)


def segment_records(header: Mapping[str, Any], events: Sequence[Any], segment_id: str) -> list[TrajectoryRecord]:
    """A trajectory JSONL file as records of one segment named ``segment_id``."""
    trajectory_id = str_(header.get("id")) or "imported"
    started_at = (
        str_(header.get("started_at"))
        or (str_(obj(events[0]).get("started_at")) if events else None)
        or "1970-01-01T00:00:00.000Z"
    )
    episode = str_(header.get("episode_id")) or str_(obj(header.get("attributes")).get("episode_id"))
    base = {"trajectory_id": trajectory_id, "segment_id": segment_id}
    seg: TrajectoryRecord = {**base, "kind": "segment", "seq": 0, "started_at": started_at}
    if episode is not None:
        seg["episode_id"] = episode
    if str_(header.get("tenant")) is not None:
        seg["tenant"] = header["tenant"]
    if "input" in header:
        seg["input"] = header["input"]
    out: list[TrajectoryRecord] = [seg]
    out.extend({**base, "kind": "event", "seq": i + 1, "event": e} for i, e in enumerate(events))
    latency = header.get("latency_ms")
    latency = latency if isinstance(latency, (int, float)) and not isinstance(latency, bool) else None
    start = parse_timestamp(started_at)
    if "output" in header or "error" in header or latency is not None:
        end: TrajectoryRecord = {
            **base,
            "kind": "end",
            "seq": len(events) + 1,
            "ended_at": iso_timestamp(start + latency) if start is not None and latency is not None else started_at,
        }
        for k in ("output", "error"):
            if k in header:
                end[k] = header[k]
        out.append(end)
    return out


def traces_from_records(records: Sequence[TrajectoryRecord], fmt: TraceFormat) -> list[ImportedTrace]:
    """Stitch records into one trace per trajectory, in first-seen order."""
    tenants = {r["trajectory_id"]: r.get("tenant") for r in records if r.get("kind") == "segment"}
    groups: dict[str, list[TrajectoryRecord]] = {}
    for r in records:
        key = f"{tenants.get(r['trajectory_id']) or ''}\0{r['trajectory_id']}"
        groups.setdefault(key, []).append(r)
    out: list[ImportedTrace] = []
    for group in groups.values():
        trajectory = stitch(group).model_dump(mode="json", by_alias=True, exclude_unset=True)
        out.append({"id": trajectory.get("id") or group[0]["trajectory_id"], "format": fmt, "trajectory": trajectory})
    return out


def split_segment(lines: Sequence[Any]) -> tuple[dict[str, Any], list[Any]] | None:
    """Header and events of a trajectory JSONL file; None when the lines are not that shape."""
    if not lines:
        return None
    head, rest = lines[0], list(lines[1:])
    h = obj(head)
    if not h or "events" in h or is_record(head):
        return None
    if not all(isinstance(obj(e).get("type"), str) for e in rest):
        return None
    if not rest and isinstance(h.get("type"), str):
        return None
    return h, rest
