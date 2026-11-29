"""Strict validation of case documents with precise issues, identical to ts/src/case/validate.ts.

Mirrors spec/schemas/evals/case/v1.json with better messages: did-you-mean on unknown keys (including near-miss
siblings like ``called`` vs ``calls``), hints for common misreadings, and matcher issues from core's compiler.
Checks run in document order, depth first.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Mapping, Sequence
from typing import cast

from viewportai.core import (
    SpecError,
    SpecIssue,
    compile_matcher,
    format_number,
    glob_to_regex,
    json_type,
    parse_duration,
)

from .._expect.sequence import GLOB_CHARS
from .._invariants.validate import expect_invariants_issues
from .._util import did_you_mean, is_int, is_num, is_plain_object, join_path, range_issues
from .._world._paths import parse_world_path

Check = Callable[[object, str, list[SpecIssue]], None]

_IDENT = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")


def _issue(out: list[SpecIssue], path: str, code: str, message: str, suggestion: str | None = None) -> None:
    out.append(SpecIssue(path=path, code=code, message=message, suggestion=suggestion))


def _type_name(v: object) -> str:
    return json_type(v)


def _expect_type(v: object, at: str, out: list[SpecIssue], *types: str) -> bool:
    t = _type_name(v)
    ok = any(want == t or (want == "integer" and t == "number" and is_int(v)) for want in types)
    if not ok:
        _issue(out, at, "type", f"expected {' or '.join(types)}, got {t}")
    return ok


def _key(at: str, k: str) -> str:
    return join_path(at, k if _IDENT.match(k) else f"[{json.dumps(k, ensure_ascii=False)}]")


def _idx(at: str, i: int) -> str:
    return f"{at}[{i}]"


# ---------------------------------------------------------------- primitives


def _str(min_length: int = 0) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if _expect_type(v, at, out, "string") and len(str(v)) < min_length:
            _issue(out, at, "min_length", "must not be empty")

    return check


def _bool(v: object, at: str, out: list[SpecIssue]) -> None:
    _expect_type(v, at, out, "boolean")


def _int(minimum: int) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if _expect_type(v, at, out, "integer") and v < minimum:  # type: ignore[operator]
            _issue(out, at, "minimum", f"expected >= {minimum}")

    return check


def _non_negative(v: object, at: str, out: list[SpecIssue]) -> None:
    if _expect_type(v, at, out, "number") and v < 0:  # type: ignore[operator]
        _issue(out, at, "minimum", "expected >= 0")


def _bool_or_string(v: object, at: str, out: list[SpecIssue]) -> None:
    _expect_type(v, at, out, "boolean", "string")


def _any_object(v: object, at: str, out: list[SpecIssue]) -> None:
    _expect_type(v, at, out, "object")


def _enum_of(*values: str) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if _expect_type(v, at, out, "string") and v not in values:
            _issue(out, at, "enum", f"expected one of {', '.join(values)}", did_you_mean(str(v), values))

    return check


def _array_of(item: Check, min_items: int = 0) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if not _expect_type(v, at, out, "array"):
            return
        xs: Sequence[object] = v  # type: ignore[assignment]
        if len(xs) < min_items:
            _issue(out, at, "min_items", f"expected at least {min_items} item{'' if min_items == 1 else 's'}")
        for i, x in enumerate(xs):
            item(x, _idx(at, i), out)

    return check


def _map_of(item: Check) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if not _expect_type(v, at, out, "object"):
            return
        o: Mapping[str, object] = v  # type: ignore[assignment]
        for k, x in o.items():
            item(x, _key(at, k), out)

    return check


_names = _array_of(_str(1))


def _range(v: object, at: str, out: list[SpecIssue]) -> None:
    out.extend(range_issues(v, lambda seg: at if seg is None else join_path(at, seg)))


def _matcher(v: object, at: str, out: list[SpecIssue]) -> None:
    try:
        compile_matcher(v, at=at)
    except SpecError as err:
        out.extend(err.issues)


def _or_placeholder(check: Check) -> Check:
    def wrapped(v: object, at: str, out: list[SpecIssue]) -> None:
        if v is not None:
            check(v, at, out)

    return wrapped


def _object(
    props: Mapping[str, Check],
    *,
    required: Sequence[str] = (),
    exclusive: Sequence[tuple[str, str]] = (),
    hints: Mapping[str, str] | None = None,
    min_properties: int | None = None,
) -> Check:
    allowed = list(props)

    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if not _expect_type(v, at, out, "object"):
            return
        o: Mapping[str, object] = v  # type: ignore[assignment]
        for k, x in o.items():
            c = props.get(k)
            if c is not None:
                c(x, _key(at, k), out)
            else:
                hint = (hints or {}).get(k)
                _issue(
                    out,
                    _key(at, k),
                    "unknown_key",
                    "unknown key",
                    hint if hint is not None else did_you_mean(k, allowed),
                )
        for r in required:
            if r not in o:
                _issue(out, _key(at, r), "required", f'missing required key "{r}"')
        for a, b in exclusive:
            if a in o and b in o:
                _issue(out, _key(at, b), "exclusive", f"{a} and {b} cannot be used together")
        if min_properties is not None and len(o) < min_properties:
            _issue(out, at, "min_properties", "must not be empty")

    return check


def _list_or(full: Check) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if isinstance(v, list):
            _names(cast("list[object]", v), at, out)
        elif _expect_type(v, at, out, "array", "object"):
            full(v, at, out)

    return check


# ---------------------------------------------------------------- expect


def _glob_issue(text: str, at: str, out: list[SpecIssue]) -> None:
    r"""A sequence name is a glob (``mcp__crm__*``) when it has ``*``, ``?``, ``[`` or ``\``; it must compile."""
    if GLOB_CHARS.search(text):
        r = glob_to_regex(text)
        if isinstance(r, str):
            _issue(out, at, "glob_invalid", r)


def _seq_name(v: object, at: str, out: list[SpecIssue]) -> None:
    _str(1)(v, at, out)
    if isinstance(v, str):
        _glob_issue(v, at, out)


_seq_names = _array_of(_seq_name)


def _seq_counts(v: object, at: str, out: list[SpecIssue]) -> None:
    _map_of(_range)(v, at, out)
    if is_plain_object(v):
        for k in cast("Mapping[str, object]", v):
            _glob_issue(k, _key(at, k), out)


def _sequence_props() -> dict[str, Check]:
    return {
        "called": _seq_names,
        "not_called": _seq_names,
        "in_order": _seq_names,
        "exactly": _or_placeholder(_seq_names),
        "unordered": _seq_names,
        "only": _seq_names,
        "first": _seq_name,
        "last": _seq_name,
        "count": _range,
        "counts": _seq_counts,
    }


_SEQUENCE_HINTS = {"calls": "called", "call": "called", "not_call": "not_called"}


def _error_expect(v: object, at: str, out: list[SpecIssue]) -> None:
    if isinstance(v, bool):
        return
    if not _expect_type(v, at, out, "boolean", "object"):
        return
    _object({"type": _matcher, "message": _matcher}, min_properties=1)(v, at, out)


def _which(v: object, at: str, out: list[SpecIssue]) -> None:
    if isinstance(v, str):
        _enum_of("any", "all", "first", "last")(v, at, out)
    elif _expect_type(v, at, out, "string", "integer") and v < 1:  # type: ignore[operator]
        _issue(out, at, "minimum", "expected >= 1")


_tool_call = _object(
    {
        "tool_name": _seq_name,
        "args": _matcher,
        "result": _matcher,
        "error": _error_expect,
        "which": _which,
        "count": _range,
        "agent": _str(1),
    },
    required=["tool_name"],
    hints={"name": "tool_name", "tool": "tool_name", "match": "which", "nth": "which", "with": "args"},
)


def _model_calls(v: object, at: str, out: list[SpecIssue]) -> None:
    if v is None:
        return
    _range(v, at, out)


_budget = _object(
    {k: _or_placeholder(_non_negative) for k in ("tokens", "input_tokens", "output_tokens", "cost_usd", "latency_ms")}
)


def _output(v: object, at: str, out: list[SpecIssue]) -> None:
    if isinstance(v, list):
        for i, m in enumerate(cast("list[object]", v)):
            _matcher(m, _idx(at, i), out)
    else:
        _matcher(v, at, out)


def _use_item(v: object, at: str, out: list[SpecIssue]) -> None:
    if isinstance(v, str):
        _str(1)(v, at, out)
        return
    if not _expect_type(v, at, out, "string", "object"):
        return
    if len(v) != 1:  # type: ignore[arg-type]
        _issue(out, at, "use_item", "expected a plugin name or { name: options }")


_event_expect = _object(
    {"type": _str(1), "where": _matcher, "count": _range}, required=["type"], hints={"match": "where"}
)


# ---------------------------------------------------------------- worlds

_WORLD_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]*")


def _world_map(item: Check) -> Check:
    """A map keyed by world name (``world:`` and ``expect.world``)."""

    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if not _expect_type(v, at, out, "object"):
            return
        for k, x in cast("Mapping[str, object]", v).items():
            p = _key(at, k)
            if not _WORLD_NAME.fullmatch(k):
                _issue(out, p, "pattern", 'use letters, digits, "_" and "-", starting with a letter')
            item(x, p, out)

    return check


_world_decls = _world_map(
    _object(
        {"use": _str(1), "seed": _any_object},
        hints={"world": "use", "from": "use", "state": "seed", "data": "seed"},
    )
)


def _world_path(*, concrete: bool) -> Check:
    def check(v: object, at: str, out: list[SpecIssue]) -> None:
        if not _expect_type(v, at, out, "string"):
            return
        text = cast("str", v)
        r = parse_world_path(text, concrete=concrete)
        if not isinstance(r, str):
            return
        fixed = None if text.startswith("$") else f"$.{text}"
        ok = fixed is not None and not isinstance(parse_world_path(fixed, concrete=concrete), str)
        _issue(out, at, "path_invalid", r, fixed if ok else None)

    return check


_world_expect = _world_map(
    _object(
        {
            "state": _matcher,
            "changed": _array_of(_world_path(concrete=True)),
            "only_changed": _array_of(_world_path(concrete=False)),
            "not_changed": _array_of(_world_path(concrete=False)),
        },
        hints={"changes": "changed", "unchanged": "not_changed", "only": "only_changed", "end_state": "state"},
    )
)


def _undeclared_worlds(expect: object, declared: Sequence[str], at: str, out: list[SpecIssue]) -> None:
    """``expect.world`` names a world the case (or the suite defaults) declares."""
    if not is_plain_object(expect) or not is_plain_object(expect.get("world")):
        return
    for name in cast("Mapping[str, object]", expect["world"]):
        if name in declared:
            continue
        _issue(
            out,
            _key(join_path(at, "world"), name),
            "world_undeclared",
            f'world "{name}" is not declared; add it under world:',
            did_you_mean(name, declared),
        )


# ``within`` refers back to Expect, so the expect check is built lazily. ``within`` reads part of the run, so it has
# no world end state: ``world`` is top level only.
def _expect_check(v: object, at: str, out: list[SpecIssue]) -> None:
    _EXPECT(v, at, out)


def _within_check(v: object, at: str, out: list[SpecIssue]) -> None:
    _WITHIN(v, at, out)


def _when_model(v: object, at: str, out: list[SpecIssue]) -> None:
    if isinstance(v, list):
        _array_of(_seq_name, 1)(cast("list[object]", v), at, out)
    elif _expect_type(v, at, out, "string", "array"):
        _seq_name(v, at, out)


def _when_expect(v: object, at: str, out: list[SpecIssue]) -> None:
    props = {k: c for k, c in _expect_props().items() if k not in ("error", "when")}
    _object(props, hints=_EXPECT_HINTS)(v, at, out)


def _when_item(v: object, at: str, out: list[SpecIssue]) -> None:
    """``when: [{model, expect}]``: expectations for matching models (names or globs); no error or nested when."""
    _object({"model": _when_model, "expect": _when_expect}, required=["model", "expect"], hints={"models": "model"})(
        v, at, out
    )


def _expect_props() -> dict[str, Check]:
    return {
        "tools": _list_or(
            _object(
                {**_sequence_props(), "no_errors": _bool, "calls": _array_of(_tool_call)},
                hints={**_SEQUENCE_HINTS, "calls": "calls", "order": "in_order"},
            )
        ),
        "model_calls": _model_calls,
        "budget": _budget,
        "output": _output,
        "error": _error_expect,
        "approvals": _list_or(
            _object(
                {
                    **_sequence_props(),
                    "status": _map_of(_enum_of("pending", "approved", "denied", "expired", "cancelled")),
                    "before_side_effect": _bool,
                },
                hints={"requested": "called", "not_requested": "not_called"},
            )
        ),
        "gated": _list_or(
            _object(
                {
                    **_sequence_props(),
                    "status": _map_of(_enum_of("allowed", "approved", "denied", "expired", "cancelled", "pending")),
                    "decision": _map_of(_enum_of("allow", "ask", "deny")),
                },
                hints=_SEQUENCE_HINTS,
            )
        ),
        "skills": _list_or(
            _object(
                {**_sequence_props(), "tokens": _non_negative},
                hints={"loaded": "called", "not_loaded": "not_called"},
            )
        ),
        "agents": _list_or(_object({**_sequence_props(), "within": _map_of(_within_check)}, hints=_SEQUENCE_HINTS)),
        "handoffs": _list_or(_object(_sequence_props(), hints=_SEQUENCE_HINTS)),
        "events": _array_of(_event_expect),
        "invariants": expect_invariants_issues,
        "use": _array_of(_use_item),
        "when": _array_of(_when_item, 1),
    }


_EXPECT_HINTS: dict[str, str] = {
    "gates": "gated",
    "policy": "gated",
    "invariant": "invariants",
    "rules": "invariants",
    "policies": "invariants",
    "custom": "use",
    "tool": "tools",
    "model_call": "model_calls",
    "round_trips": "model_calls",
    "budgets": "budget",
}
_PERCENT = re.compile(r"^[0-9]+(\.[0-9]+)?%$")


def _max_increase(v: object, at: str, out: list[SpecIssue]) -> None:
    """``max_increase``: a percentage string (``"20%"``) or US dollars (a number >= 0)."""
    if not _expect_type(v, at, out, "number", "string"):
        return
    if isinstance(v, str) and not _PERCENT.match(v):
        _issue(out, at, "pattern", 'expected a percentage like "20%" or USD')
    if not isinstance(v, str) and v < 0:  # type: ignore[operator]
        _issue(out, at, "minimum", "expected >= 0")


_baseline_expect = _object(
    {
        "tools": _enum_of("same"),
        "output": _matcher,
        "cost_usd": _object({"max_increase": _max_increase}, required=["max_increase"]),
    },
    min_properties=1,
    hints={"cost": "cost_usd", "steps": "tools"},
)
_EXPECT: Check = _object({**_expect_props(), "world": _world_expect, "baseline": _baseline_expect}, hints=_EXPECT_HINTS)
_WITHIN: Check = _object(_expect_props(), hints=_EXPECT_HINTS)

# ---------------------------------------------------------------- case and suite


def _duration(v: object, at: str, out: list[SpecIssue]) -> None:
    if not _expect_type(v, at, out, "string"):
        return
    try:
        parse_duration(cast("str", v), at=at)
    except SpecError as err:
        out.extend(err.issues)


_INSTANT = re.compile(
    r"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\.[0-9]{1,3})?)?"
    r"(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$"
)


def _instant(v: object, at: str, out: list[SpecIssue]) -> None:
    if _expect_type(v, at, out, "string") and not _INSTANT.match(cast("str", v)):
        _issue(out, at, "pattern", "expected an ISO 8601 instant like 2026-11-25T09:00:00Z")


_clock = _object({"start": _instant, "max_simulated": _duration}, required=["start"], hints={"at": "start"})

_STEP_KINDS = ("user", "approval", "event", "advance")
_approval_fields = _object(
    {
        "status": _enum_of("approved", "denied", "expired", "cancelled"),
        "approval_id": _str(1),
        "tool_name": _str(1),
        "by": _str(1),
        "reason": _str(),
        "edited_args": _any_object,
    },
    required=["status"],
    hints={
        "decision": "status",
        "id": "approval_id",
        "tool": "tool_name",
        "args": "edited_args",
        "edits": "edited_args",
    },
)


def _approval_step(v: object, at: str, out: list[SpecIssue]) -> None:
    """An edit is an approval with changed arguments (HITL approve-with-edit), so ``edited_args`` needs ``approved``."""
    _approval_fields(v, at, out)
    if is_plain_object(v) and "edited_args" in v and v.get("status") != "approved":
        _issue(out, _key(at, "edited_args"), "edit_not_approved", "edited_args needs status approved")


def _event_step(v: object, at: str, out: list[SpecIssue]) -> None:
    if not _expect_type(v, at, out, "object"):
        return
    o = cast("Mapping[str, object]", v)
    if "type" not in o:
        _issue(out, _key(at, "type"), "required", 'missing required key "type"')
    else:
        _str(1)(o["type"], _key(at, "type"), out)


_step_object = _object(
    {"user": _str(), "approval": _approval_step, "event": _event_step, "advance": _duration},
    exclusive=[(a, b) for i, a in enumerate(_STEP_KINDS) for b in _STEP_KINDS[i + 1 :]],
    hints={"prompt": "user", "message": "user", "wait": "advance", "sleep": "advance", "decision": "approval"},
)


def _script_step(v: object, at: str, out: list[SpecIssue]) -> None:
    _step_object(v, at, out)
    if is_plain_object(v) and not v:
        _issue(out, at, "min_properties", "expected one of user, approval, event or advance")


_message = _object({"role": _enum_of("system", "user", "assistant"), "content": _str()}, required=["role", "content"])
_input_object = _object(
    {
        "prompt": _str(),
        "turns": _array_of(_str(), 1),
        "script": _array_of(_script_step, 1),
        "messages": _array_of(_message),
        "context": _any_object,
    },
    exclusive=[("prompt", "turns"), ("prompt", "script"), ("turns", "script")],
)


def _input(v: object, at: str, out: list[SpecIssue]) -> None:
    if isinstance(v, str):
        return
    if _expect_type(v, at, out, "string", "object"):
        _input_object(v, at, out)


def _pass_threshold(v: object, at: str, out: list[SpecIssue]) -> None:
    if not _expect_type(v, at, out, "number"):
        return
    n: float = v  # type: ignore[assignment]
    if n <= 0 or n > 1:
        _issue(
            out,
            at,
            "range",
            "expected a fraction in (0, 1]; for a count of runs use min_passes",
            "min_passes" if n >= 1 and is_int(n) else None,
        )


def _option_props() -> dict[str, Check]:
    return {
        "tags": _names,
        "agent": _str(1),
        "skip": _bool_or_string,
        "xfail": _bool_or_string,
        "runs": _int(1),
        "pass_threshold": _pass_threshold,
        "min_passes": _int(1),
        "parallel_runs": _bool,
        "retries": _int(0),
        "timeout_ms": _int(1),
        "clock": _clock,
        "allow_empty": _bool,
        "replay": _object(
            {"tools": _enum_of("recorded"), "on_miss": _enum_of("error", "world", "live"), "allow_hosts": _names},
            hints={"onMiss": "on_miss", "miss": "on_miss", "allowHosts": "allow_hosts", "allow": "allow_hosts"},
        ),
    }


_CASE_HINTS = {
    "expected": "expect",
    "expectations": "expect",
    "prompt": "input",
    "repeat": "runs",
    "threshold": "pass_threshold",
}
_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _case_id(v: object, at: str, out: list[SpecIssue]) -> None:
    if _expect_type(v, at, out, "string") and not _ID_PATTERN.match(str(v)):
        _issue(
            out,
            at,
            "pattern",
            "use letters, digits, dot, dash and underscore, starting with a letter or digit",
        )


_ABSOLUTE = re.compile(r"^[/\\]|^[A-Za-z]:")
_SEPARATORS = re.compile(r"[/\\]")


def _fixture_path(v: object, at: str, out: list[SpecIssue]) -> None:
    """A case's ``fixture``: relative to the case file and inside its directory, so a case can never read or write
    a file elsewhere. Lexical, so both languages and the schema pattern agree on every OS: no leading ``/`` or
    ``\\``, no drive letter, no ``..`` segment."""
    if not _expect_type(v, at, out, "string"):
        return
    p = str(v)
    if not p:
        _issue(out, at, "min_length", "must not be empty")
    elif _ABSOLUTE.match(p):
        _issue(
            out,
            at,
            "fixture_path",
            f"must be relative to the case file; got absolute path {json.dumps(p, ensure_ascii=False)}",
        )
    elif ".." in _SEPARATORS.split(p):
        _issue(
            out,
            at,
            "fixture_path",
            f"must stay inside the case file's directory (no .. segment); got {json.dumps(p, ensure_ascii=False)}",
        )


def _case_props() -> dict[str, Check]:
    return {
        "$schema": _str(),
        "id": _case_id,
        "description": _str(),
        **_option_props(),
        "input": _input,
        "fixture": _fixture_path,
        "world": _world_decls,
        "expect": _expect_check,
    }


_EXCLUSIVE = [("pass_threshold", "min_passes")]
_CASE = _object(_case_props(), required=["input"], exclusive=_EXCLUSIVE, hints=_CASE_HINTS)
_SUITE_CASE = _object(_case_props(), required=["id", "input"], exclusive=_EXCLUSIVE, hints=_CASE_HINTS)
_DEFAULTS = _object({**_option_props(), "world": _world_decls, "expect": _expect_check}, exclusive=_EXCLUSIVE)
_SUITE = _object({"$schema": _str(), "defaults": _DEFAULTS, "cases": _array_of(_SUITE_CASE, 1)}, required=["cases"])


def _advances_need_a_clock(doc: object, out: list[SpecIssue]) -> None:
    """Cross-field: ``advance`` steps need a clock (the case's, or the suite's for a suite case)."""

    def check(c: object, at: str, inherited: bool) -> None:
        if not is_plain_object(c) or "clock" in c or inherited:
            return
        inp = c.get("input")
        steps = inp.get("script") if is_plain_object(inp) else None
        if not isinstance(steps, list):
            return
        for i, step in enumerate(cast("list[object]", steps)):
            if is_plain_object(step) and "advance" in step:
                _issue(
                    out,
                    join_path(at, f"input.script[{i}].advance"),
                    "requires",
                    "advance moves the case clock: add clock: { start: 2026-01-01T00:00:00Z } to the case",
                )

    if is_plain_object(doc) and isinstance(doc.get("cases"), list):
        defaults = doc.get("defaults")
        inherited = is_plain_object(defaults) and "clock" in defaults
        for i, c in enumerate(cast("list[object]", doc["cases"])):
            check(c, f"cases[{i}]", inherited)
    else:
        check(doc, "", False)


def case_file_issues(doc: object) -> list[SpecIssue]:
    """Validate one parsed case file (single case or suite). Empty means valid."""
    out: list[SpecIssue] = []
    if is_plain_object(doc) and "cases" in doc:
        _SUITE(doc, "", out)
    else:
        _CASE(doc, "", out)

    def check(c: object, at: str) -> None:
        if not is_plain_object(c):
            return
        runs = c["runs"] if is_num(c.get("runs")) else 1
        mp = c.get("min_passes")
        if is_int(mp) and mp > runs:  # type: ignore[operator]
            _issue(
                out,
                join_path(at, "min_passes"),
                "range",
                f"min_passes {format_number(mp)} is greater than runs ({format_number(runs)})",  # type: ignore[arg-type]
            )

    if is_plain_object(doc) and isinstance(doc.get("cases"), list):
        for i, c in enumerate(doc["cases"]):
            check(c, f"cases[{i}]")
    else:
        check(doc, "")

    _advances_need_a_clock(doc, out)

    # Cross-field: ``expect.world`` names declared worlds (the case's, plus the suite's for a suite case).
    def names(c: object) -> list[str]:
        return (
            list(cast("Mapping[str, object]", c["world"]))
            if is_plain_object(c) and is_plain_object(c.get("world"))
            else []
        )

    if is_plain_object(doc) and isinstance(doc.get("cases"), list):
        defaults = doc.get("defaults")
        suite = names(defaults)
        if is_plain_object(defaults):
            _undeclared_worlds(defaults.get("expect"), suite, "defaults.expect", out)
        for i, c in enumerate(doc["cases"]):
            if is_plain_object(c):
                _undeclared_worlds(c.get("expect"), [*suite, *names(c)], f"cases[{i}].expect", out)
    elif is_plain_object(doc):
        _undeclared_worlds(doc.get("expect"), names(doc), "expect", out)
    return out


def expect_issues(value: object, at: str = "expect") -> list[SpecIssue]:
    """Validate an inline Expect (``t.meets(...)``)."""
    out: list[SpecIssue] = []
    _EXPECT(value, at, out)
    return out


__all__ = ["case_file_issues", "expect_issues"]
