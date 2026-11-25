"""Plain JSON state: the check, copies, seed merging, the snapshot diff and its inverse (replaying recorded changes
onto an initial state). Mirrors ``ts/src/world/diff.ts``, pinned by spec/conformance/worlds."""

from __future__ import annotations

import math
from typing import TYPE_CHECKING, Any, Literal, NotRequired, TypedDict, TypeVar, cast

from viewportai.core import MAX_SAFE_INTEGER, deep_equal

from ._paths import Segment, format_world_path, segments_of

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence


T = TypeVar("T")


class WorldChange(TypedDict):
    """One change to a world's state. ``before`` is set for remove and replace, ``after`` for add and replace."""

    op: Literal["add", "remove", "replace"]
    path: str
    """Where, as a world path: ``$.refunds['R-1001']``."""
    before: NotRequired[Any]
    after: NotRequired[Any]


def _describe(v: object) -> str:
    if isinstance(v, float):
        return "NaN" if math.isnan(v) else "Infinity" if v > 0 else "-Infinity"
    if isinstance(v, int):
        return "an integer beyond 2^53"
    if v is None:  # pragma: no cover - None is JSON
        return "null"
    return f"a {type(v).__name__}"


def json_issue(value: object, at: Sequence[Segment] = ()) -> tuple[str, str] | None:  # noqa: PLR0911 - one per JSON type
    """Where a value stops being plain JSON, and what is there; ``None`` when it is all JSON."""
    if value is None or isinstance(value, str | bool):
        return None
    if isinstance(value, int):
        return None if abs(value) <= MAX_SAFE_INTEGER else (format_world_path(at), _describe(value))
    if isinstance(value, float):
        return None if math.isfinite(value) else (format_world_path(at), _describe(value))
    if isinstance(value, list):
        for i, x in enumerate(cast("list[object]", value)):
            bad = json_issue(x, (*at, i))
            if bad is not None:
                return bad
        return None
    if isinstance(value, dict):
        d = cast("dict[object, object]", value)
        for k in d:
            if not isinstance(k, str):
                return (format_world_path(at), f"a {type(k).__name__} key")
        for k in sorted(cast("dict[str, object]", d)):
            bad = json_issue(d[k], (*at, k))
            if bad is not None:
                return bad
        return None
    return (format_world_path(at), _describe(value))


def copy_json(value: T) -> T:
    """A deep copy of checked JSON."""
    if isinstance(value, list):
        return cast("T", [copy_json(x) for x in cast("list[object]", value)])
    if isinstance(value, dict):
        return cast("T", {k: copy_json(v) for k, v in cast("dict[str, object]", value).items()})
    return value


def merge_seed(base: Any, seed: Any) -> Any:
    """Objects merge key by key, recursively; anything else in the seed (lists, scalars, None) replaces."""
    if not isinstance(base, dict) or not isinstance(seed, dict):
        return copy_json(seed)
    out = copy_json(cast("dict[str, object]", base))
    for k, v in cast("dict[str, object]", seed).items():
        out[k] = merge_seed(out[k], v) if k in out else copy_json(v)
    return out


def _walk(before: Any, after: Any, at: list[Segment], out: list[WorldChange]) -> None:
    if deep_equal(before, after):
        return
    if isinstance(before, dict) and isinstance(after, dict):
        b = cast("dict[str, Any]", before)
        a = cast("dict[str, Any]", after)
        for k in sorted({*b, *a}):
            path = [*at, k]
            if k not in a:
                out.append({"op": "remove", "path": format_world_path(path), "before": copy_json(b[k])})
            elif k not in b:
                out.append({"op": "add", "path": format_world_path(path), "after": copy_json(a[k])})
            else:
                _walk(b[k], a[k], path, out)
        return
    if isinstance(before, list) and isinstance(after, list):
        # By index, never as moves: removing the first of three items replaces [0] and [1] and removes [2].
        bl = cast("list[object]", before)
        al = cast("list[object]", after)
        for i in range(max(len(bl), len(al))):
            path = [*at, i]
            if i >= len(al):
                out.append({"op": "remove", "path": format_world_path(path), "before": copy_json(bl[i])})
            elif i >= len(bl):
                out.append({"op": "add", "path": format_world_path(path), "after": copy_json(al[i])})
            else:
                _walk(bl[i], al[i], path, out)
        return
    replaced: WorldChange = {"op": "replace", "path": format_world_path(at)}
    replaced["before"] = copy_json(cast("object", before))
    replaced["after"] = copy_json(cast("object", after))
    out.append(replaced)


def diff_state(before: Any, after: Any) -> list[WorldChange]:
    """The changes that turn ``before`` into ``after``, in structural order (keys by code point, indexes ascending)."""
    out: list[WorldChange] = []
    _walk(before, after, [], out)
    return out


def apply_changes(state: Any, changes: Sequence[Mapping[str, Any]]) -> tuple[bool, Any]:  # noqa: PLR0912 - one per op and container
    """Replay one diff's changes onto a copy of ``state``: ``(True, new_state)``, or ``(False, path)`` naming the first
    change that does not fit. Array removals run last, highest index first (a diff only removes from the end of an
    array, so this is exact). A change does not fit when its parent is missing or of the wrong kind, an add finds the
    key taken, or a remove or replace finds something other than its recorded ``before``."""
    root: dict[str, Any] = {"value": copy_json(state)}
    removals: list[tuple[list[Any], int]] = []
    for c in changes:
        path = c.get("path")
        op = c.get("op")
        try:
            segments = segments_of(path) if isinstance(path, str) else None
        except ValueError:
            segments = None
        if segments is None:
            return False, path if isinstance(path, str) else "(missing)"
        parent: Any = root
        key: Segment = "value"
        for s in segments:
            if isinstance(parent, dict):
                parent = cast("dict[str, Any]", parent).get(cast("str", key))
            else:
                items = cast("list[Any]", parent)
                i = cast("int", key)
                parent = items[i] if i < len(items) else None
            key = s
            if not (isinstance(parent, list) if isinstance(s, int) else isinstance(parent, dict)):
                return False, path
        value = copy_json(c.get("after"))

        # A recorded ``before`` must still be there: otherwise the seed or the world changed since the recording.
        def drifted(current: Any, c: Mapping[str, Any] = c, op: Any = op) -> bool:
            return op != "add" and "before" in c and not deep_equal(current, c["before"])

        if isinstance(parent, list):
            items = cast("list[object]", parent)
            i = cast("int", key)
            if op == "add" and i == len(items):
                items.append(value)
            elif i >= len(items) or drifted(items[i]):
                return False, path
            elif op == "remove":
                removals.append((items, i))
            elif op == "replace":
                items[i] = value
            else:
                return False, path
        else:
            obj = cast("dict[str, Any]", parent)
            k = cast("str", key)
            has = obj is root or k in obj
            if (op == "add" and has) or (op != "add" and not has) or (has and drifted(obj[k])):
                return False, path
            if op == "remove":
                del obj[k]
            else:
                obj[k] = value
    for items, i in sorted(removals, key=lambda r: -r[1]):
        del items[i]
    return True, root["value"]
