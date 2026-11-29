from __future__ import annotations

import json

import pytest

pytest_plugins = ["pytester"]

AGENT = """
from viewportai.core import emit

def run(prompt: str) -> str:
    emit({"type": "model_call", "model": "m", "usage": {"input_tokens": 1, "output_tokens": 1}})
    emit({"type": "tool_call", "tool_name": "lookup_order", "args": {"order_id": "A-1001"}})
    return f"echo {prompt}"
"""


@pytest.fixture
def project(pytester: pytest.Pytester) -> pytest.Pytester:
    pytester.makepyprojecttoml('[tool.viewport.evals]\nagent = "plugin_agent:run"\n')
    pytester.makepyfile(plugin_agent=AGENT)
    (pytester.path / "evals").mkdir()
    (pytester.path / "evals" / "cases.yaml").write_text(
        "cases:\n"
        "  - { id: good, input: hi, tags: [golden], expect: { tools: [lookup_order], output: { contains: hi } } }\n"
        "  - { id: bad, input: hi, expect: { output: nope } }\n"
        "  - { id: later, input: hi, skip: outage }\n"
        "  - { id: known, input: hi, xfail: '#1', expect: { output: nope } }\n"
        "  - { id: acc, input: hi, expect: { model_calls: ~ } }\n"
    )
    pytester.syspathinsert()
    return pytester


def run(p: pytest.Pytester, *args: str) -> pytest.RunResult:
    return p.runpytest_inprocess("-p", "no:asyncio", "--viewport-mode", "live", *args)


def test_yaml_cases_are_tests(project: pytest.Pytester) -> None:
    r = run(project, "evals", "--viewport-report", f"json={project.path}/r.json", "--viewport-accept")
    r.assert_outcomes(passed=1, failed=2, skipped=1, xfailed=1)  # acc fails until its placeholder is accepted
    r.stdout.fnmatch_lines(['*x output: output: expected "nope"*', "*FAILED evals/cases.yaml::bad*"])
    report = json.loads((project.path / "r.json").read_text())
    assert report["counts"]["pass"] == 1
    assert "model_calls: 1" in (project.path / "evals" / "cases.yaml").read_text()
    run(project, "evals", "-k", "acc").assert_outcomes(passed=1)
    run(project, "evals", "-m", "golden").assert_outcomes(passed=1)


def test_collects_only_viewport_case_files(project: pytest.Pytester) -> None:
    """Dogfood finding 8: any other YAML under evals/ crashed collection with CaseLoadError."""
    evals = project.path / "evals"
    (evals / "legacy").mkdir()
    (evals / "legacy" / "harness.yaml").write_text("name: old harness\nsteps:\n  - run: send_sms\n    expect: ok\n")
    (evals / "settings.yaml").write_text("- just\n- a list\n")
    (evals / "broken-other.yaml").write_text("matrix: [unclosed\n")
    (evals / "single.yaml").write_text("id: single\ninput: hi\nexpect: { tools: [lookup_order] }\n")
    (evals / "schema-only.yaml").write_text(
        "$schema: https://getviewport.com/schemas/evals/case/v1.json\nid: typed\nprompt: hi\n"
    )
    r = run(project, "evals", "--collect-only", "-q")
    out = r.stdout.str()
    assert "evals/cases.yaml::good" in out and "evals/single.yaml::single" in out
    assert "harness" not in out and "settings" not in out and "broken-other" not in out
    # A file that declares the case schema is collected even when malformed, so its error is reported.
    assert "ERROR collecting evals/schema-only.yaml" in out and 'missing required key "input"' in out
    assert r.ret != 0


def test_collect_false_turns_yaml_collection_off_and_a_glob_list_narrows_it(project: pytest.Pytester) -> None:
    """Dogfood N6: a host whose valid case files need setup pytest does not do can opt out of collection."""
    (project.path / "evals" / "single.yaml").write_text("id: single\ninput: hi\nexpect: { tools: [lookup_order] }\n")
    project.makepyprojecttoml('[tool.viewport.evals]\nagent = "plugin_agent:run"\ncollect = false\n')
    out = run(project, "evals", "--collect-only", "-q").stdout.str()
    assert "cases.yaml" not in out and "single.yaml" not in out
    project.makepyprojecttoml('[tool.viewport.evals]\nagent = "plugin_agent:run"\ncollect = ["evals/single.yaml"]\n')
    out = run(project, "evals", "--collect-only", "-q").stdout.str()
    assert "evals/single.yaml::single" in out and "cases.yaml" not in out
    project.makepyprojecttoml('[tool.viewport.evals]\nagent = "plugin_agent:run"\ncollect = 3\n')
    assert "collect must be true, false or a list of globs" in run(project, "evals", "--collect-only").stdout.str()


def test_a_broken_case_file_still_reports_its_error(project: pytest.Pytester) -> None:
    (project.path / "evals" / "cases.yaml").write_text("cases:\n  - { id: a, input: [unclosed\n")
    r = run(project, "evals")
    r.stdout.fnmatch_lines(["*cases.yaml*"])
    assert r.ret != 0


def test_trace_in_code_async_and_repeat(project: pytest.Pytester) -> None:
    project.makepyfile(
        test_agent="""
import itertools
import pytest
from viewportai.evals import trace, lte
from plugin_agent import run

async def test_async_without_a_plugin():
    with trace() as t:
        t.output = run("A")
    assert t.called("lookup_order", order_id="A-1001")

def test_fixture(trajectory):
    run("B")
    assert trajectory.tool_names == ["lookup_order"]

counter = itertools.count()

@pytest.mark.viewport(runs=5, pass_threshold=0.6)
def test_flaky():
    assert next(counter) % 2 == 0

@pytest.mark.viewport(runs=3, min_passes=3)
def test_always_fails():
    assert False, "nope"
"""
    )
    r = run(project, "test_agent.py")
    r.assert_outcomes(passed=3, failed=1)
    r.stdout.fnmatch_lines(["*0/3 passed (need 3)*"])


def test_clock_fixture(project: pytest.Pytester) -> None:
    project.makepyfile(
        test_clock_fixture="""
from viewportai.evals import trace

async def test_reminder(clock):
    async with trace(clock=clock, fixture=False, allow_empty=True):
        await clock.sleep(3 * 24 * 3600 * 1000)
    assert clock.iso() == "2026-01-04T00:00:00.000Z"
"""
    )
    run(project, "test_clock_fixture.py").assert_outcomes(passed=1)
