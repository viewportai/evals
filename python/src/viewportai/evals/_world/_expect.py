"""``expect.world.<name>``: end-state assertions. The end state is rebuilt from the trajectory (the declared initial
state plus every recorded ``world_change`` of that world, in order), so a stored run rescores exactly like a live one
and both languages give byte-identical results. Worlds are evaluated in code point order of their names; per world:
fault, then state, changed, only_changed, not_changed. Mirrors ``ts/src/world/expect.ts``.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any, TypeAlias, cast

from viewportai.core import MatchFailure

from .._expect.result import AssertionResult, result
from .._messages import error_text, failures, msg, names
from ._diff import apply_changes, diff_state
from ._paths import PatternSegment, Segment, format_world_path, is_under, overlaps, parse_world_path, segment_key

MatchFn: TypeAlias = Callable[[object, object, str], Awaitable[list[MatchFailure]]]


def _patterns(paths: Sequence[str], *, concrete: bool) -> list[list[PatternSegment]]:
    out: list[list[PatternSegment]] = []
    for p in paths:
        r = parse_world_path(p, concrete=concrete)
        if isinstance(r, str):
            raise ValueError(f"invalid world path {p!r}: {r}")
        out.append(r)
    return out


def _concrete(paths: Sequence[str]) -> list[list[Segment]]:
    return cast("list[list[Segment]]", _patterns(paths, concrete=True))


def rebuild_state(initial: Any, name: str, t: Mapping[str, Any]) -> tuple[bool, Any]:
    """The end state of world ``name``: ``(True, state)``, or ``(False, path)`` where a recorded change does not fit."""
    state = initial
    events: list[Mapping[str, Any]] = t.get("events") or []
    for e in events:
        if e.get("type") != "world_change" or e.get("world") != name or not isinstance(e.get("changes"), list):
            continue
        ok, state = apply_changes(state, e["changes"])
        if not ok:
            return False, state
    return True, state


async def assert_worlds(
    spec: Mapping[str, Mapping[str, Any]] | None,
    t: Mapping[str, Any],
    initials: Mapping[str, Any],
    match: MatchFn,
) -> list[AssertionResult]:
    """Results for every declared world (faults) and every ``expect.world`` entry."""
    out: list[AssertionResult] = []
    expect = spec or {}
    events: list[Mapping[str, Any]] = list(t.get("events") or [])
    for name in sorted({*initials, *expect}):
        prefix = f"world.{name}"
        if name not in initials:
            out.append(result(prefix, False, msg("world.undeclared", {"name": name})))
            continue
        faults = [e for e in events if e.get("type") == "world_fault" and e.get("world") == name]
        if faults:
            listed = "; ".join(f"{f.get('tool_name')} raised {error_text(f['error'])}" for f in faults)
            out.append(result(f"{prefix}.fault", False, msg("world.fault", {"faults": listed})))
        w = expect.get(name)
        if w is None:
            continue
        initial = initials[name]
        ok, end = rebuild_state(initial, name, t)
        if not ok:
            out.append(result(prefix, False, msg("world.mismatch", {"path": str(end)})))
            continue
        changes = diff_state(initial, end)
        actual = [c["path"] for c in changes]
        actual_segs = _concrete(actual)

        if "state" in w:
            f = await match(w["state"], end, f"{prefix}.state")
            out.append(
                result(f"{prefix}.state", False, msg("world.state.fail", {"failures": failures("state", f)}))
                if f
                else result(f"{prefix}.state", True, msg("world.state.pass"))
            )
        if "changed" in w:
            unique = sorted({tuple(s): s for s in _concrete(w["changed"])}.values(), key=segment_key)
            expected = [format_world_path(s) for s in unique]
            out.append(
                result(f"{prefix}.changed", True, msg("world.changed.pass", {"paths": names(actual)}), expected, actual)
                if expected == actual
                else result(
                    f"{prefix}.changed",
                    False,
                    msg("world.changed.fail", {"paths": names(actual), "expected": names(expected)}),
                    expected,
                    actual,
                )
            )
        if "only_changed" in w:
            allowed = _patterns(w["only_changed"], concrete=False)
            shown = [format_world_path(p) for p in allowed]
            outside = [p for p, s in zip(actual, actual_segs, strict=True) if not any(is_under(s, a) for a in allowed)]
            out.append(
                result(
                    f"{prefix}.only_changed",
                    False,
                    msg("world.only_changed.fail", {"paths": names(outside), "allowed": names(shown)}),
                    shown,
                    outside,
                )
                if outside
                else result(
                    f"{prefix}.only_changed",
                    True,
                    msg("world.only_changed.pass", {"paths": names(shown)}),
                    shown,
                    actual,
                )
            )
        if "not_changed" in w:
            guarded = _patterns(w["not_changed"], concrete=False)
            shown = [format_world_path(p) for p in guarded]
            hit = [p for p, s in zip(actual, actual_segs, strict=True) if any(overlaps(s, g) for g in guarded)]
            which = [shown[j] for j, g in enumerate(guarded) if any(overlaps(s, g) for s in actual_segs)]
            out.append(
                result(
                    f"{prefix}.not_changed",
                    False,
                    msg("world.not_changed.fail", {"paths": names(hit), "guarded": names(which)}),
                    shown,
                    hit,
                )
                if hit
                else result(
                    f"{prefix}.not_changed", True, msg("world.not_changed.pass", {"paths": names(shown)}), shown, []
                )
            )
    return out
