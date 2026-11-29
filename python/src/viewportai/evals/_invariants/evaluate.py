"""Invariants over a finished trajectory: a pure function of (invariants, trajectory), byte-identical to
``ts/src/invariants/evaluate.ts`` (read its header for the semantics). The first violation Evals reports is exactly the
event where HITL, replaying the trajectory, would refuse."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast

from viewportai.core import deep_equal, format_duration, format_value, query_path
from viewportai.core.invariants import ParsedInvariant, parse_invariants

from .._expect.result import MISSING as _OMIT
from .._expect.result import AssertionResult, result
from .._messages import msg
from .._trajectory import approval_status
from .._util import is_num
from .selector import CompiledSelector, compile_selector

Doc = Mapping[str, Any]
Invariant = Mapping[str, Any]


class _Missing:
    __slots__ = ()


MISSING: Any = _Missing()


@dataclass(frozen=True, slots=True)
class Violation:
    """One guarded event that breaks an invariant."""

    invariant: str
    """The invariant's name."""
    index: int
    """0-based index into ``trajectory["events"]`` (the event HITL would refuse when replaying)."""
    message: str
    """One line: the event, what is wrong, and the nearest candidate when there is one."""


def resolve_path(e: Doc, path: str) -> Any:
    """A path resolved on an event: the single node it selects, else ``MISSING``."""
    doc = {**e, "tool": e["tool_name"]} if isinstance(e.get("tool_name"), str) and "tool" not in e else e
    nodes = query_path(doc, path)
    return nodes[0] if len(nodes) == 1 else MISSING


# ---------------------------------------------------------------- time

_RFC3339 = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(Z|[+-][0-9]{2}:[0-9]{2})"
)


def _days_from_civil(y: int, m: int, d: int) -> int:
    """Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's algorithm; exact in both languages)."""
    yy = y - 1 if m <= 2 else y
    era = yy // 400
    yoe = yy - era * 400
    doy = (153 * (m + (-3 if m > 2 else 9)) + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def event_time(e: Doc) -> int | None:
    """Epoch milliseconds of an RFC 3339 ``started_at`` (fraction truncated to ms), or None."""
    s = e.get("started_at")
    if not isinstance(s, str):
        return None
    m = _RFC3339.fullmatch(s)
    if m is None:
        return None
    y, mo, d, h, mi, se = (int(m.group(i)) for i in range(1, 7))
    leap = (y % 4 == 0 and y % 100 != 0) or y % 400 == 0
    dim = [31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if not 1 <= mo <= 12 or d < 1 or d > dim[mo - 1] or h > 23 or mi > 59 or se > 59:
        return None
    ms = int(((m.group(7) or "") + "000")[:3])
    offset = 0
    zone = m.group(8)
    if zone != "Z":
        oh, om = int(zone[1:3]), int(zone[4:6])
        if oh > 23 or om > 59:
            return None
        offset = (oh * 60 + om) * (-1 if zone[0] == "-" else 1)
    return (((_days_from_civil(y, mo, d) * 24 + h) * 60 + mi - offset) * 60 + se) * 1000 + ms


# ---------------------------------------------------------------- describing events


def describe_event(e: Doc, index: int) -> str:
    """``events[3] (turn 1, step 2) send_email({"to":"a@b.co"})``."""
    pos: list[str] = []
    if is_num(e.get("turn")):
        pos.append(f"turn {format_value(e['turn'])}")
    if is_num(e.get("step")):
        pos.append(f"step {format_value(e['step'])}")
    where = f" ({', '.join(pos)})" if pos else ""
    if e.get("type") == "tool_call":
        name = e.get("tool_name")
        args = format_value(e["args"]) if "args" in e else ""
        what = f"{name if isinstance(name, str) else '?'}({args})"
    elif e.get("type") == "approval":
        status = approval_status(e)
        tool = e.get("tool_name")
        what = f"approval of {tool}: {status}" if isinstance(tool, str) else f"approval: {status}"
    else:
        what = str(e.get("type"))
    return f"events[{index}]{where} {what}"


# ---------------------------------------------------------------- correlation


def _pairs_text(pairs: Sequence[Any]) -> str:
    return ", ".join(p.guarded if p.guarded == p.other else f"{p.guarded} as {p.other}" for p in pairs)


def _is_call_id_pair(p: Any) -> bool:
    return bool(p.guarded == "$.call_id" and p.other == "$.call_id")


def _has(e: Doc, k: str) -> bool:
    return isinstance(e.get(k), str)


def _call_correlation(g: Doc, c: Doc, ci: int, taken: dict[int, int]) -> str:
    """How a guarded event and a candidate correlate on a ``$.call_id`` pair between a tool_call and an approval:
    ``id`` (equal call ids, or the approval's ``tool_call_id`` is the call's event id), ``order`` (no ids on either
    side, same tool, the approval not yet taken), or a reason they do not."""
    call, approval = (g, c) if g.get("type") == "tool_call" else (c, g)
    if _has(call, "call_id") and _has(approval, "call_id"):
        if call["call_id"] == approval["call_id"]:
            return "id"
        return msg(
            "invariants.part.reason.same",
            {"path": "$.call_id", "actual": format_value(c["call_id"]), "expected": format_value(g["call_id"])},
        )
    if _has(approval, "tool_call_id") and _has(call, "id"):
        if approval["tool_call_id"] == call["id"]:
            return "id"
        return msg(
            "invariants.part.reason.same",
            {
                "path": "$.tool_call_id",
                "actual": format_value(approval["tool_call_id"]),
                "expected": format_value(call["id"]),
            },
        )
    by_order = (
        g is call and not _has(call, "call_id") and not _has(approval, "call_id") and not _has(approval, "tool_call_id")
    )
    if by_order and approval.get("tool_name") == call.get("tool_name"):
        owner = taken.get(ci)
        return "order" if owner is None else msg("invariants.part.reason.taken", {"index": owner})
    return msg("invariants.part.reason.same_missing", {"path": "$.call_id"})


def _correlation(g: Doc, c: Doc, ci: int, pairs: Sequence[Any], taken: dict[int, int]) -> tuple[str | None, bool]:
    """``(None, by_order)`` when correlated, else ``(reason, False)``."""
    order = False
    for p in pairs:
        call_and_approval = (g.get("type"), c.get("type")) in (("tool_call", "approval"), ("approval", "tool_call"))
        if _is_call_id_pair(p) and call_and_approval:
            how = _call_correlation(g, c, ci, taken)
            if how == "order":
                order = True
            elif how != "id":
                return how, False
            continue
        vg = resolve_path(g, p.guarded)
        vc = resolve_path(c, p.other)
        if vg is not MISSING and vc is not MISSING and deep_equal(vg, vc):
            continue
        if vc is MISSING:
            return msg("invariants.part.reason.same_missing", {"path": p.other}), False
        if vg is MISSING:
            return msg("invariants.part.reason.same_missing", {"path": p.guarded}), False
        return msg(
            "invariants.part.reason.same",
            {"path": p.other, "actual": format_value(vc), "expected": format_value(vg)},
        ), False
    return None, order


def _can_fall_back(g: Doc, pair: Any, target: CompiledSelector) -> bool:
    """A guarded event without this path can still correlate when it is a tool_call guarded by approvals."""
    return _is_call_id_pair(pair) and (
        (g.get("type") == "tool_call" and target.kind == "approval")
        or (g.get("type") == "approval" and target.kind == "tool" and _has(g, "tool_call_id"))
    )


def _authored(inv: ParsedInvariant, key: str, sub: str) -> str:
    """An authored duration as written (``followed_by.within``, ``limit.per``), for messages."""
    v: object = inv.doc.get(key)
    w: object = cast("Mapping[str, object]", v).get(sub) if isinstance(v, Mapping) else None
    return w if isinstance(w, str) else ""


@dataclass(frozen=True, slots=True)
class _Relation:
    """How candidates relate to one guarded event ``g`` under an ``after`` / ``not_after`` / ``followed_by``."""

    target: CompiledSelector
    pairs: Sequence[Any]
    taken: dict[int, int]
    within_ms: int | None
    within: str
    events: Sequence[Doc]
    g: Doc
    tg: int | None

    def relate(self, ci: int) -> tuple[str | None, bool]:
        """``(None, by_order)`` when ``events[ci]`` satisfies the operator for ``g``, else ``(why not, False)``."""
        c = self.events[ci]
        r = self.target.explain(c)
        if r is not None:
            return r, False
        reason, by_order = _correlation(self.g, c, ci, self.pairs, self.taken)
        if reason is not None or self.within_ms is None:
            return reason, by_order
        tc = event_time(c)
        if tc is None:
            return msg("invariants.part.reason.no_time"), False
        assert self.tg is not None
        delay = tc - self.tg
        if delay > self.within_ms:
            slots = {"delay": format_duration(delay), "within": self.within}
            return msg("invariants.part.reason.too_late", slots), False
        return None, by_order

    def first_match(self, order: Sequence[int], gi: int) -> int | None:
        """The nearest candidate that satisfies the operator; an approval matched by event order is taken."""
        for j in order:
            if self.target.status(self.events[j]) != "pass":
                continue
            reason, by_order = self.relate(j)
            if reason is not None:
                continue
            if by_order:
                self.taken[j] = gi
            return j
        return None


# ---------------------------------------------------------------- operators


@dataclass(frozen=True, slots=True)
class _Outcome:
    guarded: int
    violations: list[Violation]


def _selected(s: CompiledSelector, e: Doc) -> bool:
    return s.status(e) != "fail"


def _check_never(inv: ParsedInvariant, events: Sequence[Doc]) -> _Outcome:
    spec = inv.target or {}
    sel = compile_selector(spec)
    out = [
        Violation(
            inv.name,
            i,
            msg("invariants.never.fail", {"event": describe_event(e, i), "selector": format_value(spec)}),
        )
        for i, e in enumerate(events)
        if _selected(sel, e)
    ]
    return _Outcome(len(events), out)


def _check_related(inv: ParsedInvariant, events: Sequence[Doc]) -> _Outcome:
    op = inv.kind
    name = inv.name
    each = compile_selector(inv.each or {})
    spec = inv.target or {}
    target = compile_selector(spec)
    pairs = inv.same
    within_ms = inv.within_ms
    within = _authored(inv, "followed_by", "within")
    slots = {
        "selector": format_value(spec),
        "same": msg("invariants.part.same", {"paths": _pairs_text(pairs)}) if pairs else "",
        "within": msg("invariants.part.within", {"within": within}) if within_ms is not None else "",
    }
    taken: dict[int, int] = {}
    out: list[Violation] = []
    guarded = 0
    for gi, g in enumerate(events):
        if not _selected(each, g):
            continue
        guarded += 1
        event = describe_event(g, gi)
        unresolved = next((p for p in pairs if resolve_path(g, p.guarded) is MISSING), None)
        if unresolved is not None and not _can_fall_back(g, unresolved, target):
            out.append(Violation(name, gi, msg("invariants.unresolved", {"event": event, "path": unresolved.guarded})))
            continue
        tg = event_time(g) if within_ms is not None else None
        if within_ms is not None and tg is None:
            out.append(Violation(name, gi, msg("invariants.no_time", {"event": event, "key": "within"})))
            continue

        rel = _Relation(target, pairs, taken, within_ms, within, events, g, tg)
        order = range(gi + 1, len(events)) if op == "followed_by" else range(gi - 1, -1, -1)
        found = rel.first_match(order, gi)
        if op == "not_after" and found is not None:
            other = describe_event(events[found], found)
            out.append(Violation(name, gi, msg("invariants.not_after.fail", {"event": event, "other": other, **slots})))
            continue
        # Fail closed: a missing guarded path that no fallback could stand in for is a violation either way.
        if (
            unresolved is not None
            and found is None
            and not (g.get("type") == "tool_call" and target.kind == "approval")
        ):
            out.append(Violation(name, gi, msg("invariants.unresolved", {"event": event, "path": unresolved.guarded})))
            continue
        if op == "not_after" or found is not None:
            continue
        near = next((j for j in order if target.base(events[j])), None)
        nearest = (
            ""
            if near is None
            else msg(
                "invariants.part.nearest",
                {"event": describe_event(events[near], near), "reason": rel.relate(near)[0] or ""},
            )
        )
        out.append(Violation(name, gi, msg(f"invariants.{op}.fail", {"event": event, **slots, "nearest": nearest})))
    return _Outcome(guarded, out)


def _check_limit(inv: ParsedInvariant, events: Sequence[Doc]) -> _Outcome:
    name = inv.name
    each = compile_selector(inv.each or {})
    lim = inv.limit
    assert lim is not None
    by, total_path, per_ms = lim.by, lim.sum, lim.per_ms
    per = _authored(inv, "limit", "per")
    counted: list[tuple[Any, float, int | None]] = []
    out: list[Violation] = []
    guarded = 0
    for gi, g in enumerate(events):
        if not _selected(each, g):
            continue
        guarded += 1
        event = describe_event(g, gi)
        key = None if by is None else resolve_path(g, by)
        if key is MISSING:
            out.append(Violation(name, gi, msg("invariants.unresolved", {"event": event, "path": by or ""})))
            continue
        amount: float = 1
        if total_path is not None:
            v = resolve_path(g, total_path)
            if v is MISSING:
                out.append(Violation(name, gi, msg("invariants.unresolved", {"event": event, "path": total_path})))
                continue
            if not is_num(v) or not math.isfinite(v) or v < 0:
                out.append(
                    Violation(
                        name,
                        gi,
                        msg("invariants.not_numeric", {"event": event, "path": total_path, "value": format_value(v)}),
                    )
                )
                continue
            amount = v
        at = event_time(g)
        used: float = 0
        for c_key, c_amount, c_at in counted:
            if not deep_equal(c_key, key):
                continue
            # The window is |at - c_at| <= per, both ends inclusive, so an event listed earlier but stamped later
            # still counts. An earlier event without a time cannot be placed outside the window: it counts (fail
            # closed).
            if per_ms is not None and at is not None and c_at is not None and abs(at - c_at) > per_ms:
                continue
            used += c_amount
        # It happened, so it counts toward later events even when it is itself a violation.
        counted.append((key, amount, at))
        if per_ms is not None and at is None:
            out.append(Violation(name, gi, msg("invariants.no_time", {"event": event, "key": "limit.per"})))
            continue
        total = used + amount
        if total <= lim.max:
            continue
        slots: dict[str, str | int | float] = {
            "event": event,
            "total": total,
            "max": lim.max,
            "partition": ""
            if by is None
            else msg("invariants.part.partition", {"path": by, "value": format_value(key)}),
            "window": "" if per_ms is None else msg("invariants.part.window", {"per": per}),
        }
        out.append(
            Violation(
                name,
                gi,
                msg("invariants.limit.count.fail", slots)
                if total_path is None
                else msg("invariants.limit.sum.fail", {**slots, "path": total_path}),
            )
        )
    return _Outcome(guarded, out)


def _check(inv: ParsedInvariant, events: Sequence[Doc]) -> _Outcome:
    if inv.kind == "never":
        return _check_never(inv, events)
    if inv.kind == "limit":
        return _check_limit(inv, events)
    return _check_related(inv, events)


def _events(t: Mapping[str, Any]) -> Sequence[Doc]:
    evs: Sequence[Doc] = t.get("events") or []
    return evs


def find_violations(invariants: Sequence[Invariant], t: Mapping[str, Any]) -> list[Violation]:
    """Every violation of every invariant, in invariant order, then event order. Invariants must be valid."""
    events = _events(t)
    return [v for inv in parse_invariants(list(invariants)) for v in _check(inv, events).violations]


def assert_invariants(invariants: Sequence[Invariant], t: Mapping[str, Any]) -> list[AssertionResult]:
    """One assertion per invariant, named ``invariants.<name>``."""
    events = _events(t)
    out: list[AssertionResult] = []
    for inv in parse_invariants(list(invariants)):
        name = f"invariants.{inv.name}"
        outcome = _check(inv, events)
        if not outcome.violations:
            if inv.kind == "never":
                out.append(result(name, True, msg("invariants.never.pass", {"selector": format_value(inv.target)})))
                continue
            held = result(name, True, msg("invariants.pass", {"n": outcome.guarded}))
            if outcome.guarded == 0:
                # Vacuous: nothing to guard, often because the tool was never recorded. A note, never a failure.
                held["note"] = msg("invariants.note.unmatched", {"selector": format_value(inv.each)})
            out.append(held)
            continue
        first = outcome.violations[0]
        n = len(outcome.violations)
        message = first.message if n == 1 else msg("invariants.summary", {"first": first.message, "n": n})
        out.append(result(name, False, message, _OMIT, {"first_violation": first.index, "violations": n}))
    return out
