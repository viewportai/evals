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

from viewportai.core import SpecError, SpecIssue, compile_matcher, format_number, json_type

from .._util import did_you_mean, is_int, is_num, is_plain_object, join_path, range_issues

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


def _sequence_props() -> dict[str, Check]:
    return {
        "called": _names,
        "not_called": _names,
        "in_order": _names,
        "exactly": _or_placeholder(_names),
        "unordered": _names,
        "only": _names,
        "first": _str(1),
        "last": _str(1),
        "count": _range,
        "counts": _map_of(_range),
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
        "tool_name": _str(1),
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


def _expect_check(v: object, at: str, out: list[SpecIssue]) -> None:
    _EXPECT(v, at, out)


_EXPECT: Check = _object(
    {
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
        "skills": _list_or(
            _object(
                {**_sequence_props(), "tokens": _non_negative},
                hints={"loaded": "called", "not_loaded": "not_called"},
            )
        ),
        "agents": _list_or(_object({**_sequence_props(), "within": _map_of(_expect_check)}, hints=_SEQUENCE_HINTS)),
        "handoffs": _list_or(_object(_sequence_props(), hints=_SEQUENCE_HINTS)),
        "events": _array_of(_event_expect),
        "use": _array_of(_use_item),
    },
    hints={
        "custom": "use",
        "tool": "tools",
        "model_call": "model_calls",
        "round_trips": "model_calls",
        "budgets": "budget",
    },
)

# ---------------------------------------------------------------- case and suite

_message = _object({"role": _enum_of("system", "user", "assistant"), "content": _str()}, required=["role", "content"])
_input_object = _object(
    {
        "prompt": _str(),
        "turns": _array_of(_str(), 1),
        "messages": _array_of(_message),
        "context": _any_object,
    },
    exclusive=[("prompt", "turns")],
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
        "allow_empty": _bool,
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


def _case_props() -> dict[str, Check]:
    return {
        "$schema": _str(),
        "id": _case_id,
        "description": _str(),
        **_option_props(),
        "input": _input,
        "fixture": _str(1),
        "expect": _expect_check,
    }


_EXCLUSIVE = [("pass_threshold", "min_passes")]
_CASE = _object(_case_props(), required=["input"], exclusive=_EXCLUSIVE, hints=_CASE_HINTS)
_SUITE_CASE = _object(_case_props(), required=["id", "input"], exclusive=_EXCLUSIVE, hints=_CASE_HINTS)
_DEFAULTS = _object({**_option_props(), "expect": _expect_check}, exclusive=_EXCLUSIVE)
_SUITE = _object({"$schema": _str(), "defaults": _DEFAULTS, "cases": _array_of(_SUITE_CASE, 1)}, required=["cases"])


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
    return out


def expect_issues(value: object, at: str = "expect") -> list[SpecIssue]:
    """Validate an inline Expect (``t.meets(...)``)."""
    out: list[SpecIssue] = []
    _EXPECT(value, at, out)
    return out


__all__ = ["case_file_issues", "expect_issues"]
