"""Invariants (``invariant/v1``): HITL's seed vectors, the in-code API, policy files and case files."""

from __future__ import annotations

import calendar
import warnings
from pathlib import Path
from typing import Any

import pytest
from viewportai.core import SpecError
from viewportai.core.yaml import load_yaml

from viewportai.evals import (
    InvariantLoadError,
    InvariantWarning,
    Trace,
    ViewportEvalsError,
    load_invariants,
    parse_case_file,
    parse_invariants_file,
    violations,
)
from viewportai.evals._invariants.evaluate import event_time
from viewportai.evals._invariants.validate import invariant_list_issues

# The shared invariant/v1 vectors (seeded by HITL, now owned by core). Skipped when neither checkout is present.
_WORKSPACE = Path(__file__).resolve().parents[3]
_CANDIDATES = [_WORKSPACE / r / "spec" / "conformance" / "invariants" for r in ("core", "hitl")]
HITL = next((d for d in _CANDIDATES if d.is_dir()), _CANDIDATES[0])


def _yaml_in(d: Path) -> list[tuple[str, Any]]:
    return [(p.name, load_yaml(p.read_text(encoding="utf-8"), file=p.name).value) for p in sorted(d.glob("*.yaml"))]


def _seed_cases(sub: str) -> list[Any]:
    if not HITL.is_dir():
        return [
            pytest.param(
                None, marks=pytest.mark.skip(reason=f"neither the core nor the hitl checkout is next to evals ({HITL})")
            )
        ]
    return [
        pytest.param(c, id=f"{name}: {c['name']}")
        for name, doc in _yaml_in(HITL / sub if sub else HITL)
        for c in doc["cases"]
    ]


@pytest.mark.parametrize("case", _seed_cases(""))
def test_hitl_seed_vectors_agree(case: dict[str, Any]) -> None:
    found = violations(case["invariants"], {"events": case["trajectory_events"]})
    got: list[dict[str, Any]] = []
    for inv in case["invariants"]:
        first = next((v for v in found if v.invariant == inv["name"]), None)
        got.append(
            {"name": inv["name"], "status": "pass"}
            if first is None
            else {"name": inv["name"], "status": "fail", "first_violation": first.index}
        )
    assert got == case["expect"]


@pytest.mark.parametrize("case", _seed_cases("invalid"))
def test_hitl_seed_invalid_documents_agree(case: dict[str, Any]) -> None:
    # Compare the keys each expected issue lists (path, code, and suggestion where the vector pins one).
    want: list[dict[str, Any]] = case["issues"]
    got = invariant_list_issues(case["invariants"], "invariants")
    keys = [list(w) for w in want] + [["path", "code"]] * max(0, len(got) - len(want))
    assert [{k: getattr(i, k) for k in ks} for i, ks in zip(got, keys, strict=False)] == want


# ---------------------------------------------------------------- in-code API

TRAJECTORY: dict[str, Any] = {
    "events": [
        {"type": "model_call", "model": "m"},
        {"type": "approval", "decision": "ask", "status": "approved", "tool_name": "send_email", "call_id": "c1"},
        {"type": "tool_call", "tool_name": "send_email", "call_id": "c1", "args": {"to": "a@example.com"}},
        {"type": "tool_call", "tool_name": "send_email", "call_id": "c2", "args": {"to": "b@example.com"}},
    ]
}
APPROVAL_FIRST = {
    "name": "approval before any send",
    "each": {"tool": "send_*"},
    "after": {"approval": {"tool": "send_*", "status": ["approved", "allowed"]}},
    "same": "$.call_id",
}
NEVER_DELETE = {"name": "never delete", "never": {"tool": "delete_account"}}


def test_upholds_returns_a_check_that_explains_itself() -> None:
    t = Trace(trajectory=TRAJECTORY)
    check = t.upholds([APPROVAL_FIRST, NEVER_DELETE])
    assert not check
    assert [(a["name"], a["passed"]) for a in check.assertions] == [
        ("invariants.approval before any send", False),
        ("invariants.never delete", True),
    ]
    assert repr(check) == (
        'invariants.approval before any send: events[3] send_email({"to":"b@example.com"}) has no earlier '
        '{"approval":{"status":["approved","allowed"],"tool":"send_*"}} with the same $.call_id; nearest: events[1] '
        'approval of send_email: approved ($.call_id is "c1", not "c2")'
    )
    assert t.upholds(NEVER_DELETE)
    assert repr(t.upholds(NEVER_DELETE)) == "<Check passed (1 assertions)>"


def test_an_empty_trace_upholds_nothing_by_accident() -> None:
    empty = Trace(trajectory={"events": []})
    with pytest.raises(ViewportEvalsError) as err:
        empty.upholds(NEVER_DELETE)
    assert err.value.code == "evals.nothing_captured"
    with pytest.raises(ViewportEvalsError) as err:
        empty.violations(NEVER_DELETE)
    assert err.value.code == "evals.nothing_captured"
    allowed = Trace(trajectory={"events": []}, allow_empty=True)
    assert allowed.upholds(NEVER_DELETE)
    assert allowed.violations(NEVER_DELETE) == []


def test_an_each_that_matched_no_event_says_so() -> None:
    t = Trace(trajectory=TRAJECTORY)
    texts: dict[str, Any] = {"name": "texts after approval", "each": {"tool": "send_sms"}, "after": {"approval": {}}}
    note = (
        'note invariants.texts after approval: each {"tool":"send_sms"} matched no event in this run, so nothing was'
        " checked"
    )
    check = t.upholds([texts, NEVER_DELETE])
    assert check
    assert check.message == f"passed\n{note}"
    assert repr(check) == f"<Check passed (2 assertions)>; {note}"
    failing = t.upholds([APPROVAL_FIRST, texts])
    assert failing.message.split("\n")[1:] == [note]
    assert repr(failing).startswith("invariants.approval before any send: ")


def test_violations_lists_each_offending_event() -> None:
    t = Trace(trajectory=TRAJECTORY)
    [v] = t.violations(APPROVAL_FIRST)
    assert (v.invariant, v.index) == ("approval before any send", 3)
    assert t.violations([NEVER_DELETE]) == []
    assert len(violations(NEVER_DELETE, {"events": [{"type": "tool_call", "tool_name": "delete_account"}]})) == 1


def test_invalid_invariants_raise_with_paths() -> None:
    t = Trace(trajectory=TRAJECTORY)
    with pytest.raises(InvariantLoadError):
        t.upholds({"name": "x", "each": {"tool": "a"}})
    with pytest.raises(InvariantLoadError) as err:
        t.violations([NEVER_DELETE, NEVER_DELETE])
    assert [(i.path, i.code) for i in err.value.issues] == [("invariants[1].name", "duplicate_name")]


def test_meets_reads_invariants_files_relative_to_the_working_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "policy.yaml").write_text("invariants:\n  - { name: never delete, never: { tool: delete_account } }\n")
    monkeypatch.chdir(tmp_path)
    t = Trace(trajectory=TRAJECTORY)
    check = t.meets({"invariants": {"file": "policy.yaml"}})
    assert [a["name"] for a in check.assertions] == ["invariants.never delete"]
    with pytest.raises(SpecError) as err:
        t.meets({"invariants": [{"file": "missing.yaml"}]})
    assert [(i.path, i.code) for i in err.value.issues] == [("expect.invariants[0].file", "file_missing")]


# ---------------------------------------------------------------- policy files

POLICY = """# A HITL policy: only invariants: is read.
version: 1
rules:
  refunds: { allow: lookup_order }
invariants:
  - name: approval before any send
    each: { tool: "send_*" }
    after: { approval: { tool: "send_*", status: [approved, allowed] } }
    same: $.call_id
  - name: grant first
    each: { tool: send_sms }
    after: { tool: record_grant }
"""


def test_load_invariants_reads_only_invariants_and_warns(tmp_path: Path) -> None:
    path = tmp_path / "policy.yaml"
    path.write_text(POLICY)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        loaded = load_invariants(path)
    assert [i["name"] for i in loaded] == ["approval before any send", "grant first"]
    assert [(w.category, str(w.message)) for w in caught] == [
        (
            InvariantWarning,
            f"{path}:10:5 invariants[1]: after has no same: one earlier event covers every later guarded event",
        )
    ]


@pytest.mark.parametrize(
    ("text", "want"),
    [
        ("rules: {}\n", [("invariants", "required", 1, 1)]),
        ("- a\n", [("", "type", 1, 1)]),
        ("invariants: {}\n", [("invariants", "type", 1, 13)]),
        ("invariants:\n  - { name: x, each: { tool: a } }\n", [("invariants[0]", "operator_missing", 2, 5)]),
    ],
)
def test_invalid_policy_files_report_positions(text: str, want: list[tuple[str, str, int, int]]) -> None:
    with pytest.raises(InvariantLoadError) as err:
        parse_invariants_file(text, "p.yaml")
    assert [(i.path, i.code, i.line, i.column) for i in err.value.issues] == want


# ---------------------------------------------------------------- case files


def test_case_files_inline_file_references(tmp_path: Path) -> None:
    (tmp_path / "refs-policy.yaml").write_text(POLICY)
    text = """input: x
expect:
  invariants:
    - { file: refs-policy.yaml }
    - { name: never delete, never: { tool: delete_account } }
  agents:
    within:
      support:
        invariants: { file: refs-policy.yaml }
"""
    [loaded] = parse_case_file(text, str(tmp_path / "refs.yaml"))
    expect = loaded.case["expect"]
    assert [i["name"] for i in expect["invariants"]] == ["approval before any send", "grant first", "never delete"]
    assert len(expect["agents"]["within"]["support"]["invariants"]) == 2
    policy = str(tmp_path / "refs-policy.yaml")
    assert [(w.file, w.line, w.code) for w in loaded.warnings] == [
        (policy, 10, "invariant.uncorrelated"),
        (policy, 10, "invariant.uncorrelated"),
    ]


def test_case_files_report_issues_in_referenced_files_and_duplicates(tmp_path: Path) -> None:
    (tmp_path / "bad-policy.yaml").write_text("invariants:\n  - { name: x, never: { tool: a }, extra: 1 }\n")
    (tmp_path / "dup-policy.yaml").write_text("invariants:\n  - { name: never delete, never: { tool: b } }\n")
    case = str(tmp_path / "c.yaml")

    def issues(text: str) -> list[tuple[str | None, str, str, int | None]]:
        with pytest.raises(SpecError) as err:
            parse_case_file(text, case)
        return [(i.file, i.path, i.code, i.line) for i in err.value.issues]

    assert issues("input: x\nexpect:\n  invariants: { file: bad-policy.yaml }\n") == [
        (str(tmp_path / "bad-policy.yaml"), "invariants[0].extra", "unknown_key", 2)
    ]
    assert issues(
        "input: x\nexpect:\n  invariants:\n    - { name: never delete, never: { tool: a } }\n"
        "    - { file: dup-policy.yaml }\n"
    ) == [(case, "expect.invariants", "duplicate_name", 4)]


def test_suite_invariant_redefined_by_a_case_is_rejected() -> None:
    text = """defaults:
  expect:
    invariants: [{ name: never delete, never: { tool: a } }]
cases:
  - id: c1
    input: x
    expect:
      invariants: [{ name: never delete, never: { tool: b } }]
"""
    with pytest.raises(Exception, match="defined twice"):
        parse_case_file(text, "s.yaml")


# ---------------------------------------------------------------- event times


def _utc(y: int, m: int, d: int, h: int = 0) -> int:
    return calendar.timegm((y, m, d, h, 0, 0)) * 1000


@pytest.mark.parametrize(
    ("started_at", "want"),
    [
        ("2026-11-25T10:00:00Z", _utc(2026, 11, 25, 10)),
        ("2026-11-25T10:00:00.1239Z", _utc(2026, 11, 25, 10) + 123),
        ("2026-11-25T05:30:00-04:30", _utc(2026, 11, 25, 10)),
        ("2024-02-29T00:00:00+00:00", _utc(2024, 2, 29)),
        ("1969-12-31T23:59:59.999Z", -1),
        ("2023-02-29T00:00:00Z", None),
        ("2026-13-01T00:00:00Z", None),
        ("2026-11-25T24:00:00Z", None),
        ("2026-11-25T10:00:00+24:00", None),
        ("2026-11-25 10:00:00Z", None),
        ("2026-11-25T10:00:00Z\n", None),
        ("２０２６-11-25T10:00:00Z", None),  # noqa: RUF001  (Unicode digits are not RFC 3339 digits)
        (1764064800000, None),
    ],
)
def test_event_times(started_at: object, want: int | None) -> None:
    assert event_time({"started_at": started_at}) == want
