"""Compiled ``invariant/v1`` selectors, identical to ``ts/src/invariants/selector.ts``. ``base`` is the loose kind test
(event type and tool name) used to pick the nearest candidate; ``status`` is the full tri-state test; ``explain`` says
why an event the base picks does not match."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from viewportai.core import CompiledMatcher, MatchStatus, compile_matcher

from .._messages import failures, msg
from .._trajectory import approval_status
from .validate import SELECTOR_OPERATORS

Doc = Mapping[str, Any]
_GLOB_CHARS = re.compile(r"[*?\[\\]")


@dataclass(frozen=True, slots=True)
class CompiledSelector:
    kind: Literal["tool", "approval", "event"]
    base: Callable[[Doc], bool]
    status: Callable[[Doc], MatchStatus]
    explain: Callable[[Doc], str | None]
    """None when the event matches; else why not (for an event ``base`` picks)."""


def _names(p: object) -> CompiledMatcher:
    """A name is a glob when it has ``*``, ``?``, ``[`` or ``\\``; otherwise it must be equal."""

    def one(x: str) -> dict[str, str]:
        return {"glob": x} if _GLOB_CHARS.search(x) else {"equals": x}

    items: list[str] = [p] if isinstance(p, str) else list(p)  # type: ignore[call-overload]
    spec: object = one(items[0]) if len(items) == 1 else {"any_of": [one(x) for x in items]}
    return compile_matcher(spec)


def _compile(spec: object, at: str) -> CompiledMatcher:
    return compile_matcher(spec, at=at, operators=SELECTOR_OPERATORS)


def _name_ok(m: CompiledMatcher | None, e: Doc) -> bool:
    if m is None:
        return True
    name = e.get("tool_name")
    return isinstance(name, str) and m.match(name).passed


def _args_of(e: Doc) -> object:
    args = e.get("args")
    return {} if args is None else args


def compile_selector(s: Mapping[str, Any]) -> CompiledSelector:
    if "tool" in s:
        tool = _names(s["tool"])
        args = _compile(s["args"], "args") if "args" in s else None
        ok: bool | None = s.get("ok")

        def tool_base(e: Doc) -> bool:
            return e.get("type") == "tool_call" and _name_ok(tool, e)

        def ok_fails(e: Doc) -> bool:
            return ok is not None and (e.get("error") is None) != ok

        def tool_status(e: Doc) -> MatchStatus:
            if not tool_base(e) or ok_fails(e):
                return "fail"
            return args.match(_args_of(e)).status if args is not None else "pass"

        def tool_explain(e: Doc) -> str | None:
            if ok_fails(e):
                return msg("invariants.part.reason.failed" if ok else "invariants.part.reason.succeeded")
            if args is None:
                return None
            r = args.match(_args_of(e))
            return None if r.passed else failures("args", r.failures)

        return CompiledSelector("tool", tool_base, tool_status, tool_explain)

    if "approval" in s:
        a: Mapping[str, Any] = s["approval"]
        names = _names(a["tool"]) if "tool" in a else None
        want = a.get("status")
        statuses: list[str] | None = None if want is None else [want] if isinstance(want, str) else list(want)

        def approval_base(e: Doc) -> bool:
            return e.get("type") == "approval" and _name_ok(names, e)

        def status_fails(e: Doc) -> bool:
            return statuses is not None and approval_status(e) not in statuses

        def approval_match(e: Doc) -> MatchStatus:
            return "pass" if approval_base(e) and not status_fails(e) else "fail"

        def approval_explain(e: Doc) -> str | None:
            return msg("invariants.part.reason.status", {"status": approval_status(e)}) if status_fails(e) else None

        return CompiledSelector("approval", approval_base, approval_match, approval_explain)

    where = _compile(s["where"], "where") if "where" in s else None
    event_type = s["event"]

    def event_base(e: Doc) -> bool:
        return bool(e.get("type") == event_type)

    def event_status(e: Doc) -> MatchStatus:
        if not event_base(e):
            return "fail"
        return where.match(e).status if where is not None else "pass"

    def event_explain(e: Doc) -> str | None:
        if where is None:
            return None
        r = where.match(e)
        return None if r.passed else failures("where", r.failures)

    return CompiledSelector("event", event_base, event_status, event_explain)
