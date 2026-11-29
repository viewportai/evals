from __future__ import annotations

import io
import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from viewportai.evals._case.load import LoadedCase
from viewportai.evals.cli import CliIo, main, parse_trace, select_cases


def cli(tmp: Path, *argv: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    code = main(
        list(argv),
        CliIo(stdout=out, stderr=err, cwd=str(tmp), env=env or {}, now=lambda: datetime(2026, 1, 1, tzinfo=UTC)),
    )
    return code, out.getvalue(), err.getvalue()


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "pyproject.toml").write_text('[tool.viewport.evals]\nagent = "evals.agent:run"\n')
    code, out, _ = cli(tmp_path, "init")
    assert code == 0 and "created  evals/example.yaml" in out
    monkeypatch.syspath_prepend(str(tmp_path))  # pyright: ignore[reportUnknownMemberType]
    monkeypatch.chdir(tmp_path)
    return tmp_path


def test_help_version_and_unknown(tmp_path: Path) -> None:
    assert cli(tmp_path)[0] == 2
    assert cli(tmp_path, "--help")[0] == 0
    assert cli(tmp_path, "--version")[1].strip() == "0.1.1"
    code, _, err = cli(tmp_path, "nope")
    assert code == 2 and 'unknown command "nope"' in err
    code, _, err = cli(tmp_path, "run", "--bogus")
    assert code == 2 and "unrecognized arguments" in err
    for cmd in ("run", "validate", "show", "schema", "init", "import", "migrate"):
        assert cli(tmp_path, cmd, "--help")[0] == 0


def test_init_run_validate_accept(project: Path) -> None:
    assert "exists   evals/example.yaml" in cli(project, "init")[1]
    code, out, _ = cli(project, "run", "--mode", "live")
    assert code == 0, out
    assert out.startswith("PASS example")
    assert "1 passed (live)" in out
    code, out, _ = cli(project, "validate")
    assert code == 0 and "1 case in 1 file: valid" in out

    (project / "evals" / "acc.yaml").write_text(
        "# keep me\ninput: hi\nallow_empty: true\nexpect:\n  tools: { exactly: ~ }\n  model_calls: ~\n  budget: { tokens: ~ }\n"
    )
    code, _, err = cli(project, "run", "--mode", "live", "--accept", "--grep", "acc")
    assert "accepted acc.expect.tools.exactly" in err
    text = (project / "evals" / "acc.yaml").read_text()
    assert "# keep me" in text and "exactly: []" in text and "model_calls: 0" in text
    assert cli(project, "run", "--mode", "live", "--tag", "none")[0] == 2

    (project / "evals" / "bad.yaml").write_text("input: hi\nexpect: { model_calls: 3, tool: [x] }\n")
    code, out, _ = cli(project, "validate")
    assert code == 2 and "bad.yaml:2:" in out and "1 issue" in out
    code, _, err = cli(project, "run")
    assert code == 2 and 'Did you mean "tools"' in err


def test_run_and_validate_skip_other_yaml_and_warn_on_a_mistyped_case(project: Path) -> None:
    """Other tools' YAML under evals/ is skipped by the loader (run, validate, run_cases), not only by pytest. A file
    that looks like a mistyped case warns; a file given by path always loads, so its errors show."""
    evals = project / "evals"
    (evals / "legacy").mkdir()
    (evals / "legacy" / "harness.yaml").write_text("name: old harness\nsteps: [ { run: send_sms } ]\n")
    (evals / "typo.yaml").write_text("id: t\ninputs: hi\n")
    (evals / "orphan.yaml").write_text("expect: { tools: [lookup] }\n")
    code, out, err = cli(project, "validate")
    assert code == 0, err
    assert err == (
        "warning: evals/orphan.yaml: skipped: not a case file? (it has expect but no input or cases)\n"
        'warning: evals/typo.yaml: skipped: not a case file? (it has "inputs"; did you mean "input"?)\n'
    )
    code, out, err = cli(project, "run", "--mode", "live", "--no-results")
    assert "example" in out and "harness" not in out + err
    code, out, _ = cli(project, "validate", "evals/typo.yaml")
    assert code == 2 and 'missing required key "input"' in out

    from viewportai.evals import CaseFileWarning, load_cases

    with pytest.warns(CaseFileWarning) as caught:
        assert [lc.case["id"] for lc in load_cases()] == ["example"]
    assert sorted(str(w.message).split(":")[0] for w in caught) == ["evals/orphan.yaml", "evals/typo.yaml"]


def test_validate_prints_invariant_warnings_once(project: Path) -> None:
    (project / "evals" / "policy.yaml").write_text(
        "rules: {}\ninvariants:\n  - { name: grant first, each: { tool: a }, after: { tool: b } }\n"
    )
    (project / "evals" / "cases.yaml").write_text(
        "cases:\n  - { id: c1, input: x, expect: { invariants: { file: policy.yaml } } }\n"
        "  - { id: c2, input: y, expect: { invariants: { file: policy.yaml } } }\n"
    )
    code, out, _ = cli(project, "validate", "evals/cases.yaml")
    assert code == 0
    warnings = [line for line in out.splitlines() if line.startswith("warning: ")]
    assert len(warnings) == 1
    assert warnings[0].endswith(
        "policy.yaml:3:5 invariants[0]: after has no same: one earlier event covers every later guarded event "
        "(invariant.uncorrelated)"
    )


def test_run_reporters_bail_and_modes(project: Path) -> None:
    (project / "evals" / "fail.yaml").write_text("input: x\nallow_empty: true\nexpect: { output: nope }\n")
    code, out, _ = cli(
        project,
        "run",
        "--mode",
        "live",
        "--reporter",
        "json=out/r.json",
        "--reporter",
        "junit",
        "--concurrency",
        "1",
        "--bail",
    )
    assert code == 1
    report = json.loads((project / "out" / "r.json").read_text())
    assert report["counts"]["fail"] == 1
    assert "<testsuites" in out
    code, out, _ = cli(project, "run", "--mode", "live", env={"GITHUB_ACTIONS": "true"})
    assert "::error" in out
    code, _, err = cli(project, "run", "--rerecord", "--mode", "live")
    assert code == 2 and "--rerecord" in err
    code, _, err = cli(project, "run", "--mode", "bogus")
    assert code == 2
    assert cli(project, "run", "--concurrency", "0")[0] == 2
    code, out, _ = cli(project, "run", "--mode", "replay", "--grep", "example")
    assert code == 1 and "evals.fixture_missing" in out


def test_show_import_schema(project: Path) -> None:
    traj = {"events": [{"type": "agent", "id": "a", "name": "support"},
                       {"type": "model_call", "parent_id": "a", "model": "m", "usage": {"input_tokens": 3, "output_tokens": 4}, "latency_ms": 5},
                       {"type": "tool_call", "parent_id": "a", "tool_name": "t", "args": {"x": 1}, "result": 2},
                       {"type": "approval", "tool_name": "t", "decision": "ask", "status": "approved", "decided_by": "me"},
                       {"type": "skill_load", "skill": "s", "tokens": 9}, {"type": "skill_unload", "skill": "s", "reason": "done"},
                       {"type": "handoff", "to_agent": "b"}, {"type": "message", "role": "user", "content": "hi"},
                       {"type": "guardrail", "triggered": True}], "output": "refund for A-1001", "latency_ms": 12}  # fmt: skip
    (project / "t.json").write_text(json.dumps(traj))
    code, out, _ = cli(project, "import", "t.json", "--case", "example")
    assert code == 0 and "wrote 1 run" in out
    code, out, _ = cli(project, "import", "t.json", "--case", "example", "--append")
    assert "appended 1 run" in out
    fx = "evals/__fixtures__/example.fixture.json"
    code, out, _ = cli(project, "show", fx, "--run", "2")
    assert code == 0
    assert "  agent support\n    model m  3 in / 4 out  5ms" in out
    assert "approval t ask -> approved by me" in out and "guardrail" in out
    assert "| 12ms" in out
    assert cli(project, "show", fx, "--run", "9")[0] == 2
    assert cli(project, "show", fx, "--run", "x")[0] == 2
    assert cli(project, "show")[0] == 2
    code, out, _ = cli(project, "run", "--mode", "rescore", "--grep", "example")
    assert code == 0, out
    (project / "s.jsonl").write_text('{"id": "trj_1"}\n{"type": "model_call", "model": "m"}\n')
    assert cli(project, "import", "s.jsonl", "--case", "nope", "--out", "x.fixture.json")[0] == 0
    for bad in ("", "[1]", "{bad\n", '{"events": 1}\n{"type": 1}'):
        (project / "b.json").write_text(bad)
        assert cli(project, "import", "b.json", "--case", "example")[0] == 2
    assert cli(project, "import", "t.json")[0] == 2
    code, out, _ = cli(project, "import", "t.json", "--case", "nope")
    assert code == 0 and out.startswith("wrote case nope to evals/nope.yaml\n")

    code, out, _ = cli(project, "schema", "report")
    assert code == 0 and json.loads(out)["$id"].endswith("/evals/report/v1.json")
    assert cli(project, "schema", "nope")[0] == 2
    assert cli(project, "schema", "report", "--project")[0] == 2
    code, out, _ = cli(project, "schema", "--project")
    assert code == 0
    assert json.loads((project / ".viewport" / "case.schema.json").read_text())["$id"].endswith("project.json")
    assert cli(project, "migrate")[0] == 2


def test_conformance_command(tmp_path: Path, spec_dir: Path) -> None:
    code, out, _ = cli(tmp_path, "conformance", str(spec_dir / "conformance"), "--emit")
    assert code == 0 and out.count("\n") > 100


def test_parse_trace_and_select() -> None:
    assert parse_trace('[{"events": []}, {"events": []}]', "x") == [{"events": []}, {"events": []}]
    lcs = [
        LoadedCase({"id": "a", "input": "x", "tags": ["t"]}, "f"),
        LoadedCase({"id": "b", "input": "x", "description": "zed"}, "f"),
    ]
    assert [x.case["id"] for x in select_cases(lcs, tags=["t"])] == ["a"]
    assert [x.case["id"] for x in select_cases(lcs, exclude_tags=["t"])] == ["b"]
    assert [x.case["id"] for x in select_cases(lcs, grep="ze")] == ["b"]
    with pytest.raises(Exception, match="--grep"):
        select_cases(lcs, grep="(")


def test_exporter_reporters_never_fail_the_run_unless_strict(project: Path) -> None:
    env = {"PHOENIX_BASE_URL": "http://127.0.0.1:9"}  # nothing listens: the export fails
    code, out, _ = cli(project, "run", "--mode", "live", "--reporter", "phoenix", env=env)
    assert code == 0 and "phoenix export failed (results are unaffected)" in out
    code, _, err = cli(project, "run", "--mode", "live", "--reporter", "phoenix", "--strict-export", env=env)
    assert code == 2 and "evals.export_failed" in err
