from __future__ import annotations

import asyncio
import http.client
import json
import os
import socket
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime
from io import StringIO
from pathlib import Path
from typing import Any

import pytest
from viewportai.core import emit

from viewportai.evals._case.files import load_cases
from viewportai.evals._config import resolve_config
from viewportai.evals._run.runner import RunOptions, arun_cases
from viewportai.evals.cli import CliIo, main
from viewportai.evals.reporters import BaseReporter, RunStartInfo
from viewportai.evals.results import (
    LOCK_FILE,
    ResultsServer,
    ResultsWriter,
    case_dir_name,
    is_results_path,
    parse_range,
    read_runs_index,
    reindex,
    results_enabled,
    results_reporter,
    upsert_run,
    with_lock,
)
from viewportai.evals.results._indexes import write_runs_index
from viewportai.evals.results._layout import RESULTS_SCHEMAS

pytest_plugins = ["pytester"]

SCHEMAS = Path(__file__).resolve().parents[2] / "spec" / "schemas" / "evals"

SHOP_AGENT = """
T = "https://getviewport.com/schemas/trajectory/v1.json"


def run(prompt: str) -> dict:
    orders = [w[2:] for w in prompt.split(" ") if w.startswith("r:")]
    events = [{"type": "model_call", "model": "toy", "usage": {"input_tokens": 10, "output_tokens": 5, "cost_usd": 0.001}}]
    for i, order in enumerate(orders):
        events.append({"id": f"evt_call_{i}", "type": "tool_call", "tool_name": "issue_refund", "args": {"order_id": order}})
        events.append({
            "id": f"evt_world_{i}", "type": "world_change", "parent_id": f"evt_call_{i}", "world": "shop",
            "changes": [{"op": "add", "path": f"$.refunds['{order}-{i}']", "after": {"order_id": order}}],
        })
    return {"$schema": T, "output": "refunded " + ",".join(orders), "events": events}
"""

SHOP_SUITE = """defaults:
  expect:
    invariants:
      - name: one refund per order
        each: { tool: issue_refund }
        limit: { max: 1, by: $.args.order_id }
cases:
  - id: refund-once
    tags: [golden]
    input: "r:A-1"
    expect:
      tools: [issue_refund]
  - id: refund-twice
    input: "r:A-1 r:A-1"
  - id: no-world
    input: "hello"
    allow_empty: true
"""


def read(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def lines(path: Path) -> list[dict[str, Any]]:
    return [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines() if x]


def cli(tmp: Path, *argv: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
    out, err = StringIO(), StringIO()
    code = main(
        list(argv),
        CliIo(stdout=out, stderr=err, cwd=str(tmp), env=env or {}, now=lambda: datetime(2026, 1, 1, tzinfo=UTC)),
    )
    return code, out.getvalue(), err.getvalue()


@pytest.fixture
def shop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "pyproject.toml").write_text('[tool.viewport.evals]\nagent = "shop_agent:run"\n')
    (tmp_path / "shop_agent.py").write_text(SHOP_AGENT)
    (tmp_path / "evals").mkdir()
    (tmp_path / "evals" / "shop.yaml").write_text(SHOP_SUITE)
    monkeypatch.syspath_prepend(str(tmp_path))  # pyright: ignore[reportUnknownMemberType]
    monkeypatch.chdir(tmp_path)
    return tmp_path


def runs_dir(root: Path) -> Path:
    return root / ".viewport" / "evals" / "runs"


def only_run(root: Path) -> Path:
    runs = [p for p in runs_dir(root).iterdir() if p.name.startswith("evr_")]
    assert len(runs) == 1
    return runs[0]


def validator(name: str) -> Any:
    jsonschema = pytest.importorskip("jsonschema")
    from referencing import Registry, Resource

    core = SCHEMAS.parents[3] / "core" / "spec" / "schemas"
    docs = [read(p) for p in SCHEMAS.glob("*/v1.json")] + [read(core / s / "v1.json") for s in ("matcher", "range")]
    resources: list[tuple[str, Resource[Any]]] = [(d["$id"], Resource.from_contents(d)) for d in docs]
    registry: Registry[Any] = Registry[Any]().with_resources(resources)
    return jsonschema.Draft202012Validator(read(SCHEMAS / name / "v1.json"), registry=registry)


def valid(name: str, doc: Any) -> None:
    errors = [e.message for e in validator(name).iter_errors(doc)]
    assert errors == []


# ---------------------------------------------------------------- writer


def test_run_writes_the_whole_layout(shop: Path) -> None:
    code, _, _ = cli(shop, "run", "--mode", "live", "--tenant", "acme")
    assert code == 1
    run = only_run(shop)
    run_doc = read(run / "run.json")
    valid("run", run_doc)
    assert run_doc["status"] == "failed" and run_doc["ok"] is False and run_doc["tenant"] == "acme"
    assert run_doc["cases"] == 3 and run_doc["counts"]["pass"] == 2 and run_doc["counts"]["fail"] == 1
    assert run_doc["tool"]["language"] == "python" and run_doc["report"] == "report.json"
    assert run_doc["config"]["file"] == "pyproject.toml" and len(run_doc["config"]["sha256"]) == 64

    runs = read(runs_dir(shop) / "index.json")
    valid("index", runs)
    assert runs["kind"] == "runs" and [r["id"] for r in runs["items"]] == [run.name]
    cases = read(run / "index.json")
    valid("index", cases)
    assert [(c["id"], c["status"], c.get("verdict")) for c in cases["items"]] == [
        ("refund-once", "pass", "cases/refund-once/verdict.json"),
        ("refund-twice", "fail", "cases/refund-twice/verdict.json"),
        ("no-world", "pass", "cases/no-world/verdict.json"),
    ]
    assert cases["items"][0]["file"] == "evals/shop.yaml" and cases["items"][0]["tags"] == ["golden"]

    twice = run / "cases" / "refund-twice"
    verdict = read(twice / "verdict.json")
    valid("verdict", verdict)
    assert "duration_ms" not in verdict and "latency_ms" not in verdict["runs"][0]["stats"]
    attempts = read(twice / "index.json")
    valid("index", attempts)
    assert attempts["items"] == [
        {
            "n": 1,
            "status": "failed",
            "retries": 0,
            "latency_ms": attempts["items"][0]["latency_ms"],
            "trajectory": "attempt-1.trajectory.jsonl",
            "world": "attempt-1.world.json",
            "invariants": "attempt-1.invariants.json",
        }
    ]
    traj = lines(twice / "attempt-1.trajectory.jsonl")
    assert traj[0]["output"] == "refunded A-1,A-1" and "events" not in traj[0]
    assert [e["type"] for e in traj[1:]] == ["model_call", "tool_call", "world_change", "tool_call", "world_change"]
    world = read(twice / "attempt-1.world.json")
    valid("world", world)
    assert world["worlds"]["shop"]["changes"] == [
        {"op": "add", "path": "$.refunds['A-1-0']", "after": {"order_id": "A-1"}, "event": 2, "tool_call": 1},
        {"op": "add", "path": "$.refunds['A-1-1']", "after": {"order_id": "A-1"}, "event": 4, "tool_call": 3},
    ]
    inv = read(twice / "attempt-1.invariants.json")
    valid("invariants", inv)
    [result] = inv["results"]
    assert result["passed"] is False and "events[3]" in result["message"]
    assert [(v["event"], v["turn"]) for v in result["violations"]] == [(3, 0)]
    assert not (run / "cases" / "no-world" / "attempt-1.world.json").exists()

    files = [p.relative_to(runs_dir(shop)).as_posix() for p in runs_dir(shop).rglob("*") if p.is_file()]
    assert [f for f in files if not is_results_path(f)] == []


def test_on_locally_off_in_ci_and_env_dir(shop: Path) -> None:
    cli(shop, "run", "--mode", "live", env={"CI": "true"})
    assert not runs_dir(shop).exists()
    cli(shop, "run", "--mode", "live", "--no-results")
    assert not runs_dir(shop).exists()
    out = shop / "out" / "r"
    cli(shop, "run", "--mode", "live", "--results", env={"CI": "true", "VIEWPORT_EVALS_RESULTS_DIR": str(out)})
    assert len([p for p in out.iterdir() if p.name.startswith("evr_")]) == 1
    assert "contradict" in cli(shop, "run", "--results", "--no-results")[2]
    assert results_enabled(None, {}) and not results_enabled(None, {"CI": "1"}) and results_enabled(True, {"CI": "1"})
    assert results_enabled(None, {"CI": "False"})


def test_results_dir_from_pyproject(shop: Path) -> None:
    (shop / "pyproject.toml").write_text(
        '[tool.viewport.evals]\nagent = "shop_agent:run"\nresults_dir = "custom/runs"\n'
    )
    cli(shop, "run", "--mode", "live")
    assert len([p for p in (shop / "custom" / "runs").iterdir() if p.name.startswith("evr_")]) == 1


async def test_streams_attempts_and_a_retry_truncates(tmp_path: Path) -> None:
    gate = asyncio.Event()
    calls = 0

    async def agent(prompt: str) -> str:
        nonlocal calls
        calls += 1
        emit({"type": "tool_call", "tool_name": "flaky" if calls == 1 else "lookup", "args": {"n": calls}})
        if calls == 1:
            raise RuntimeError("boom")
        await gate.wait()
        emit({"type": "tool_call", "tool_name": "refund", "args": {}})
        return "ok"

    (tmp_path / "c.yaml").write_text(
        "id: c\ninput: hi\nretries: 1\nallow_empty: true\nexpect: { tools: [lookup, refund] }\n"
    )
    cases = load_cases([str(tmp_path / "c.yaml")], cwd=str(tmp_path))
    reporter = results_reporter(str(tmp_path / "runs"), cwd=str(tmp_path), git=False)
    reporter.on_run_start(RunStartInfo("live", 1, False))
    config = resolve_config(agent=agent, root_dir=str(tmp_path))
    opts = RunOptions(
        config=config,
        mode="live",
        on_case_start=reporter.case_start,
        on_case_done=reporter.on_case_done,
        observer=reporter,
    )
    task = asyncio.ensure_future(arun_cases(cases, opts))
    case_dir = Path(reporter.writer.run_dir) / "cases" / "c"
    file = case_dir / "attempt-1.trajectory.jsonl"
    for _ in range(200):
        if file.exists() and len(lines(file)) == 2:
            break
        await asyncio.sleep(0.01)
    live = lines(file)
    assert live[0]["id"].startswith("trj_") and live[0]["input"] == "hi"
    assert live[1]["tool_name"] == "lookup" and live[1]["id"].startswith("evt_")
    assert read(Path(reporter.writer.run_dir) / "run.json")["status"] == "running"
    assert read(case_dir / "index.json")["items"] == [
        {"n": 1, "status": "running", "trajectory": "attempt-1.trajectory.jsonl"}
    ]
    gate.set()
    report = await task
    reporter.on_run_end(report)
    final = lines(file)
    assert [e["tool_name"] for e in final[1:]] == ["lookup", "refund"]
    assert final[0]["output"] == "ok"
    assert read(case_dir / "index.json")["items"][0]["status"] == "passed"
    assert read(case_dir / "index.json")["items"][0]["retries"] == 1
    assert read(Path(reporter.writer.run_dir) / "run.json")["status"] == "passed"


def test_run_cases_drives_reporters_and_writes_results_like_the_cli(shop: Path) -> None:
    """Dogfood finding 7: run_cases never called on_run_start, on_case_done or on_run_end, so run.json stayed
    "running"; and RunOptions needed a config positional."""
    from viewportai.evals import load_cases, run_cases

    seen: list[str] = []

    class Spy:
        name = "spy"

        def on_run_start(self, info: RunStartInfo) -> None:
            seen.append(f"start:{info.mode}:{info.cases}")

        def on_case_done(self, verdict: dict[str, Any]) -> None:
            seen.append(f"done:{verdict['id']}")

        def on_run_end(self, report: dict[str, Any]) -> None:
            seen.append(f"end:{report['ok']}")

        def case_start(self, lc: Any) -> None:
            seen.append(f"case:{lc.case['id']}")

    report = run_cases(load_cases(), mode="live", concurrency=1, reporters=[Spy()], results=True)
    assert report["ok"] is False
    assert seen == [
        "start:live:3",
        *[f"{k}:{c}" for c in ("refund-once", "refund-twice", "no-world") for k in ("case", "done")],
        "end:False",
    ]
    run = only_run(shop)
    run_doc = read(run / "run.json")
    valid("run", run_doc)
    assert run_doc["status"] == "failed" and run_doc["counts"]["pass"] == 2
    assert run_doc["config"]["file"] == "pyproject.toml"
    twice = run / "cases" / "refund-twice"
    assert read(twice / "verdict.json")["status"] == "fail"
    assert [e["type"] for e in lines(twice / "attempt-1.trajectory.jsonl")[1:]][:2] == ["model_call", "tool_call"]
    assert (twice / "attempt-1.world.json").exists() and (twice / "attempt-1.invariants.json").exists()


def test_run_options_resolve_the_project_config_and_results_takes_a_dir(shop: Path) -> None:
    from viewportai.evals import load_cases, run_cases

    opts = RunOptions(mode="live")  # no config: the nearest pyproject, as the CLI reads it
    assert opts.config.root_dir == str(shop)
    reporter = results_reporter(str(shop / "mine"), git=False)
    report = run_cases(load_cases(), opts, reporters=[reporter], results="elsewhere")
    assert report["counts"]["pass"] == 2
    for root in (shop / "mine", shop / "elsewhere"):
        [run] = [p for p in root.iterdir() if p.name.startswith("evr_")]
        assert read(run / "run.json")["status"] == "failed"
    assert not runs_dir(shop).exists()  # off unless asked


async def test_arun_cases_marks_results_interrupted_when_a_reporter_raises(shop: Path) -> None:
    from viewportai.evals import load_cases

    class Boom(BaseReporter):
        name = "boom"

        def on_case_done(self, verdict: dict[str, Any]) -> None:
            raise RuntimeError("reporter broke")

    with pytest.raises(RuntimeError, match="reporter broke"):
        await arun_cases(load_cases(), mode="live", concurrency=1, reporters=[Boom()], results=True)
    assert read(only_run(shop) / "run.json")["status"] == "interrupted"


def test_interrupt_marks_unfinished_work(tmp_path: Path) -> None:
    from viewportai.evals._case.load import LoadedCase

    w = ResultsWriter(str(tmp_path), git=False)
    lc = LoadedCase({"id": "slow", "input": "x"}, "evals/x.yaml", 0)
    w.start(RunStartInfo("live", 1, False))
    w.case_start(lc)
    w.attempt_start(lc, 1, {"$schema": "x", "id": "trj_1", "started_at": "2026-01-01T00:00:00.000Z"})
    w.interrupt()
    w.interrupt()
    run = Path(w.run_dir)
    assert read(run / "run.json")["status"] == "interrupted"
    assert read(run / "index.json")["items"][0]["status"] == "incomplete"
    assert read(run / "cases" / "slow" / "index.json")["items"][0]["status"] == "incomplete"
    runs = read_runs_index(str(tmp_path))
    assert runs is not None and runs[0]["status"] == "interrupted"


def test_a_write_error_warns_once_and_the_run_continues(shop: Path) -> None:
    (shop / ".viewport" / "evals").mkdir(parents=True)
    (shop / ".viewport" / "evals" / "runs").write_text("a file where the dir should be")
    (shop / "evals" / "shop.yaml").write_text("input: r:A-1\n")
    code, _, err = cli(shop, "run", "--mode", "live")
    assert code == 0
    assert err.count("results not written") == 1


def test_results_are_not_written_through_a_symlinked_viewport_dir(
    shop: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    outside = tmp_path_factory.mktemp("outside")
    (shop / ".viewport").symlink_to(outside, target_is_directory=True)
    (shop / "evals" / "shop.yaml").write_text("input: r:A-1\n")
    code, _, err = cli(shop, "run", "--mode", "live")
    assert code == 0
    assert err.count("results not written") == 1
    assert "not writing outside the project" in err
    assert list(outside.iterdir()) == []


def test_case_dir_names_and_layout_paths() -> None:
    assert case_dir_name("refund-once") == "refund-once"
    assert case_dir_name("tests/test_x.py::test_a[1/2]").startswith("tests_test_x.py__test_a_1_2_-")
    assert case_dir_name("..").startswith("case-")
    assert case_dir_name("a/é😀").startswith("a___-")  # one _ per code point, as in TypeScript
    assert case_dir_name("x" * 101) == "x" * 64 + "-" + case_dir_name("x" * 101)[-12:]
    assert is_results_path("evr_1/cases/a/attempt-2.trajectory.jsonl")
    for bad in (".index.lock", "../index.json", "evr_1/run.html", "evr_1/.run.json.1.tmp", "evr_1/cases/a/x.json"):
        assert not is_results_path(bad), bad


# ---------------------------------------------------------------- runs index


def _summary(i: int) -> dict[str, Any]:
    return {
        "id": f"evr_{i:026d}",
        "path": f"evr_{i:026d}/run.json",
        "status": "passed",
        "started_at": "2026-01-01T00:00:00.000Z",
        "mode": "replay",
        "language": "python",
        "counts": dict.fromkeys(("pass", "fail", "error", "skip", "xfail", "xpass"), 0),
    }


def test_runs_index_pages(tmp_path: Path) -> None:
    items = [_summary(i) for i in range(1203)]
    write_runs_index(str(tmp_path), items)
    p0, p1, p2 = (read(tmp_path / n) for n in ("index.json", "index-1.json", "index-2.json"))
    valid("index", p0)
    assert (p0["page"], p0["pages"], p0["next"], "prev" in p0) == (0, 3, "index-1.json", False)
    assert (p1["prev"], p1["next"], p2["prev"], "next" in p2) == ("index.json", "index-2.json", "index-1.json", False)
    assert len(p0["items"]) == 500 and len(p2["items"]) == 203 and p0["items"][0]["id"] == items[-1]["id"]
    assert len(read_runs_index(str(tmp_path)) or []) == 1203
    write_runs_index(str(tmp_path), items[:10])
    assert not (tmp_path / "index-1.json").exists() and not (tmp_path / "index-2.json").exists()


def test_concurrent_writers_keep_every_update(tmp_path: Path) -> None:
    script = (
        "import json, sys\n"
        "from viewportai.evals.results import upsert_run\n"
        "folder, start = sys.argv[1], int(sys.argv[2])\n"
        "for i in range(start, start + 10):\n"
        "    upsert_run(folder, {{'$schema': {!r}, 'id': f'evr_{{i:026d}}', 'status': 'passed',\n"
        "        'started_at': '2026-01-01T00:00:00.000Z', 'mode': 'replay', 'cases': 0,\n"
        "        'tool': {{'package': 'p', 'version': '1', 'language': 'python'}}, 'counts': {{}}}})\n"
    ).format(RESULTS_SCHEMAS["run"])
    procs = [
        subprocess.Popen([sys.executable, "-c", script, str(tmp_path), str(start)]) for start in (0, 100, 200, 300)
    ]
    assert [p.wait(60) for p in procs] == [0, 0, 0, 0]
    assert len(read_runs_index(str(tmp_path)) or []) == 40
    assert not (tmp_path / LOCK_FILE).exists()


def test_stale_lock_is_broken_live_lock_times_out(tmp_path: Path) -> None:
    (tmp_path / LOCK_FILE).write_text("{}")
    with pytest.raises(Exception, match="held by another process"):
        with_lock(str(tmp_path), LOCK_FILE, lambda: 1, timeout_s=0.05)
    old = time.time() - 60
    os.utime(tmp_path / LOCK_FILE, (old, old))
    assert with_lock(str(tmp_path), LOCK_FILE, lambda: 2, timeout_s=0.05) == 2
    assert not (tmp_path / LOCK_FILE).exists()


def test_reindex_rebuilds_every_index(shop: Path) -> None:
    cli(shop, "run", "--mode", "live")
    cli(shop, "run", "--mode", "live", "--grep", "once")
    root = runs_dir(shop)
    before = (root / "index.json").read_text()
    run = sorted(p for p in root.iterdir() if p.name.startswith("evr_"))[0]
    case_index = (run / "index.json").read_text()
    attempt_index = (run / "cases" / "refund-twice" / "index.json").read_text()
    for p in (root / "index.json", run / "index.json", run / "cases" / "refund-twice" / "index.json"):
        p.unlink()
    (root / "not-a-run").mkdir()
    (root / "evr_link").symlink_to(shop / "evals")
    code, out, _ = cli(shop, "results", "reindex")
    assert (code, out) == (0, "reindexed .viewport/evals/runs: 2 runs, 4 cases\n")
    assert (root / "index.json").read_text() == before
    assert (run / "index.json").read_text() == case_index
    assert (run / "cases" / "refund-twice" / "index.json").read_text() == attempt_index
    (root / "index.json").write_text("{not json")
    upsert_run(str(root), read(run / "run.json"))
    assert (root / "index.json").read_text() == before
    assert "missing action" in cli(shop, "results")[2]
    assert 'unknown action "rebuild"' in cli(shop, "results", "rebuild")[2]
    assert cli(shop, "results", "--help")[1].startswith("Usage: viewport-evals results reindex")
    assert cli(shop, "results", "reindex", "elsewhere")[1] == "reindexed elsewhere: 0 runs, 0 cases\n"
    assert reindex(str(shop / "nowhere")).runs == 0


def test_pytest_plugin_writes_results(pytester: pytest.Pytester) -> None:
    pytester.makepyprojecttoml('[tool.viewport.evals]\nagent = "shop_agent:run"\n')
    pytester.makepyfile(shop_agent=SHOP_AGENT)
    (pytester.path / "evals").mkdir()
    (pytester.path / "evals" / "shop.yaml").write_text(SHOP_SUITE)
    pytester.syspathinsert()
    r = pytester.runpytest_inprocess(
        "-p", "viewport_evals", "-p", "no:asyncio", "--viewport-mode", "live", "--viewport-results", "evals"
    )
    r.assert_outcomes(passed=2, failed=1)
    run = only_run(pytester.path)
    assert read(run / "run.json")["status"] == "failed"
    assert [c["id"] for c in read(run / "index.json")["items"]] == ["refund-once", "refund-twice", "no-world"]
    assert (run / "cases" / "refund-twice" / "attempt-1.world.json").exists()
    r = pytester.runpytest_inprocess(
        "-p", "viewport_evals", "-p", "no:asyncio", "--viewport-mode", "live", "--no-viewport-results", "evals"
    )
    assert len([p for p in runs_dir(pytester.path).iterdir() if p.name.startswith("evr_")]) == 1


# ---------------------------------------------------------------- server

TRAJ = '{"id":"trj_1"}\n{"id":"evt_1","type":"tool_call"}\n'


@pytest.fixture
def served(tmp_path: Path) -> dict[str, Path]:
    d = tmp_path / "runs"
    case_dir = d / "evr_A" / "cases" / "c1"
    case_dir.mkdir(parents=True)
    (d / "index.json").write_text('{"items":[]}\n', newline="\n")
    (d / LOCK_FILE).write_text("{}", newline="\n")
    (d / "evr_A" / "run.json").write_text('{"id":"evr_A"}\n', newline="\n")
    (d / "evr_A" / ".run.json.1.abcd.tmp").write_text("partial", newline="\n")
    (d / "evr_A" / "run.html").write_text("<script>alert(1)</script>", newline="\n")
    (d / "evr_A" / "evil.json").write_text("{}", newline="\n")
    (case_dir / "attempt-1.trajectory.jsonl").write_text(TRAJ, newline="\n")
    (case_dir / "verdict.json").write_text('{"id":"c1"}\n', newline="\n")
    outside = tmp_path / "secret"
    (outside / "cases" / "c1").mkdir(parents=True)
    (outside / "run.json").write_text('{"secret":true}\n', newline="\n")
    (outside / "cases" / "c1" / "verdict.json").write_text('{"secret":true}\n', newline="\n")
    (d / "evr_OUT").symlink_to(outside)
    (d / "evr_A" / "report.json").symlink_to(outside / "run.json")
    (d / "evr_A" / "index.json").symlink_to(case_dir / "verdict.json")
    bundle = tmp_path / "bundle"
    (bundle / "assets").mkdir(parents=True)
    (bundle / "index.html").write_text("<!doctype html><title>viewer</title>", newline="\n")
    (bundle / "assets" / "app.js").write_text("console.log(1)", newline="\n")
    (bundle / ".env").write_text("SECRET=1", newline="\n")
    (bundle / "assets" / "leak.json").symlink_to(outside / "run.json")
    return {"dir": d, "bundle": bundle, "outside": outside}


def get(
    port: int, path: str, headers: dict[str, str] | None = None, method: str = "GET"
) -> tuple[int, dict[str, str], str]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
    for k, v in {"Host": f"127.0.0.1:{port}", **(headers or {})}.items():
        conn.putheader(k, v)
    conn.endheaders()
    res = conn.getresponse()
    body = res.read().decode()
    conn.close()
    return res.status, {k.lower(): v for k, v in res.getheaders()}, body


def raw(port: int, text: str) -> str:
    with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
        s.sendall(text.encode())
        chunks: list[bytes] = []
        while chunk := s.recv(65536):
            chunks.append(chunk)
    return b"".join(chunks).decode()


@pytest.fixture
def server(served: dict[str, Path]) -> Any:
    s = ResultsServer(str(served["dir"]), port=0).serve_in_thread()
    yield s
    s.close()


def test_serves_layout_json_with_strict_headers(server: ResultsServer) -> None:
    status, headers, body = get(server.port, "/results/index.json")
    assert (status, body) == (200, '{"items":[]}\n')
    assert headers["content-type"] == "application/json"
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["cache-control"] == "no-store"
    assert headers["content-security-policy"] == "default-src 'none'; sandbox"
    status, headers, body = get(server.port, "/results/evr_A/cases/c1/attempt-1.trajectory.jsonl")
    assert (status, body, headers["content-type"]) == (200, TRAJ, "application/x-ndjson")
    assert get(server.port, "/results/evr_A/index.json")[2] == '{"id":"c1"}\n'
    status, headers, body = get(server.port, "/results/evr_A/run.json", method="HEAD")
    assert (status, body, headers["content-length"]) == (200, "", "15")


@pytest.mark.parametrize(
    "path",
    [
        "/results/../runs/index.json",
        "/results/%2e%2e/secret/run.json",
        "/results/evr_A/../index.json",
        "/results/.index.lock",
        "/results/evr_A/.run.json.1.abcd.tmp",
        "/results/evr_A/run.html",
        "/results/evr_A/evil.json",
        "/results/evr_OUT/run.json",
        "/results/evr_OUT/cases/c1/verdict.json",
        "/results/evr_A/report.json",
        "/results/",
        "/results/nope/run.json",
    ],
)
def test_refuses_traversal_dotfiles_html_and_symlinks_out(server: ResultsServer, path: str) -> None:
    status, headers, body = get(server.port, path)
    assert status == 404
    assert headers["content-type"] == "application/json" and headers["x-content-type-options"] == "nosniff"
    assert "secret" not in body


def test_malformed_targets_and_hosts(server: ResultsServer) -> None:
    port = server.port
    for path in ("/results/evr_A%2frun.json", "/results/%5c..%5crun.json", "/results//index.json", "/%ff"):
        assert get(port, path)[0] == 400, path
    absolute = (
        f"GET http://evil.test/results/index.json HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    assert raw(port, absolute).startswith("HTTP/1.1 400")
    for host in ("evil.test", f"evil.test:{port}", "127.0.0.1:1"):
        assert get(port, "/results/index.json", {"Host": host})[0] == 403
    assert get(port, "/results/index.json", {"Host": f"LOCALHOST:{port}"})[0] == 200
    # Whitespace around a field value is not part of it (RFC 9110 5.5): both languages read the same Host. A bad
    # target is answered 400 once the Host passes, 403 when it does not.
    for pad in (" ", "\t", " \t "):
        padded = f"GET /%ff HTTP/1.1\r\nHost:{pad}127.0.0.1:{port}{pad}\r\nConnection: close\r\n\r\n"
        assert raw(port, padded).startswith("HTTP/1.1 400"), repr(pad)
    inner = f"GET /%ff HTTP/1.1\r\nHost: 127.0.0.1 :{port}\r\nConnection: close\r\n\r\n"
    assert raw(port, inner).startswith("HTTP/1.1 403")
    assert raw(port, "GET /results/index.json HTTP/1.0\r\n\r\n").startswith("HTTP/1.1 403")
    status, headers, _ = get(port, "/results/index.json", method="POST")
    assert (status, headers["allow"]) == (405, "GET, HEAD")
    bogus = raw(port, f"BREW /x HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")
    assert bogus.startswith("HTTP/1.1 501") and "<html" not in bogus.lower() and "nosniff" in bogus


def test_range_requests_on_jsonl(server: ResultsServer) -> None:
    path = "/results/evr_A/cases/c1/attempt-1.trajectory.jsonl"
    first = TRAJ.index("\n") + 1
    status, headers, body = get(server.port, path, {"Range": f"bytes={first}-"})
    assert (status, body) == (206, TRAJ[first:])
    assert headers["content-range"] == f"bytes {first}-{len(TRAJ) - 1}/{len(TRAJ)}"
    status, headers, _ = get(server.port, path, {"Range": f"bytes={len(TRAJ)}-"})
    assert (status, headers["content-range"]) == (416, f"bytes */{len(TRAJ)}")
    assert get(server.port, path, {"Range": "bytes=-5"})[2] == TRAJ[-5:]
    assert get(server.port, path, {"Range": "bytes=0-3"})[2] == TRAJ[:4]
    assert get(server.port, path, {"Range": "bytes=0-1,4-5"})[:3:2] == (200, TRAJ)


def test_parse_range() -> None:
    assert parse_range(None, 10) is None
    assert parse_range("bytes=2-", 10) == (2, 9)
    assert parse_range("bytes=2-100", 10) == (2, 9)
    assert parse_range("bytes=-3", 10) == (7, 9)
    assert parse_range("bytes=-30", 10) == (0, 9)
    assert parse_range("bytes=10-", 10) == "unsatisfiable"
    assert parse_range("bytes=-0", 10) == "unsatisfiable"
    assert parse_range("bytes=0-", 0) == "unsatisfiable"
    assert parse_range("bytes=5-2", 10) is None
    assert parse_range("bytes=-", 10) is None
    assert parse_range("items=0-1", 10) is None


def test_placeholder_page_escapes_run_data(served: dict[str, Path]) -> None:
    (served["dir"] / "index.json").write_text(
        json.dumps(
            {
                "$schema": RESULTS_SCHEMAS["index"],
                "kind": "runs",
                "page": 0,
                "pages": 1,
                "items": [
                    {
                        "id": "evr_A",
                        "path": "evr_A/run.json",
                        "status": "<img src=x onerror=alert(1)>",
                        "started_at": "2026-11-25T00:00:00.000Z",
                        "mode": "replay",
                        "language": "python",
                        "counts": {"pass": 2, "fail": 1},
                    }
                ],
            }
        )
    )
    with ResultsServer(str(served["dir"]), port=0).serve_in_thread() as s:
        status, headers, body = get(s.port, "/")
        assert status == 200 and headers["content-type"] == "text/html; charset=utf-8"
        assert "default-src 'none'" in headers["content-security-policy"]
        assert 'href="/results/evr_A/run.json"' in body and "2 pass, 1 fail" in body
        assert "<img" not in body and "<script" not in body
        assert "Viewport Evals results" in get(s.port, "/runs/evr_A")[2]  # every path is the shell
        assert get(s.port, "/_viewer/app.js")[0] == 404  # no bundle, no viewer files


def test_bundle_from_its_own_path(served: dict[str, Path]) -> None:
    with ResultsServer(str(served["dir"]), port=0, bundle=str(served["bundle"])).serve_in_thread() as s:
        status, headers, body = get(s.port, "/")
        assert (status, body) == (200, "<!doctype html><title>viewer</title>")
        assert "script-src 'self'" in headers["content-security-policy"]
        assert "<title>viewer</title>" in get(s.port, "/runs/evr_A/cases/c1")[2]
        assert "<title>viewer</title>" in get(s.port, "/assets/app.js")[2]  # not a viewer path
        _, headers, _ = get(s.port, "/_viewer/assets/app.js")
        assert headers["content-type"] == "text/javascript; charset=utf-8"
        assert headers["cache-control"] == "public, max-age=3600"
        for path in (
            "/_viewer/.env",
            "/_viewer/assets/leak.json",
            "/_viewer/assets/../../secret/run.json",
            "/_viewer/",
        ):
            assert get(s.port, path)[0] == 404, path
        assert "<title>viewer</title>" in get(s.port, "/_viewer/index.html")[2]
        assert "<title>viewer</title>" in get(s.port, "/.env")[2]  # the shell, never the file
        assert get(s.port, "/results/index.json")[1]["content-type"] == "application/json"


def test_ui_command_serves_until_stopped(served: dict[str, Path]) -> None:
    from viewportai.evals.results._cli import ui_command

    out = StringIO()
    stop = threading.Event()
    io = CliIo(stdout=out, stderr=StringIO(), cwd=str(served["dir"]), env={})
    t = threading.Thread(
        target=ui_command,
        args=([str(served["dir"]), "--port", "0", "--bundle", str(served["bundle"])], io),
        kwargs={"stop": stop},
        daemon=True,  # a failed assertion must not leave a server keeping the session alive
    )
    t.start()
    for _ in range(200):
        if "127.0.0.1:" in out.getvalue():
            break
        time.sleep(0.01)
    port = int(out.getvalue().split("127.0.0.1:")[1].split("/")[0])
    assert get(port, "/results/index.json")[0] == 200
    stop.set()
    t.join(5)
    assert not t.is_alive()

    d = served["dir"]
    assert "--port must be 0 to 65535" in cli(d, "ui", "--port", "70000")[2]
    assert "--bundle: no index.html" in cli(d, "ui", "--bundle", str(d))[2]
    assert 'unexpected argument "b"' in cli(d, "ui", "a", "b")[2]
    assert cli(d, "ui", "--help")[1].startswith("Usage: viewport-evals ui")
    with ResultsServer(str(d), port=0) as taken:
        assert "is in use" in cli(d, "ui", str(d), "--port", str(taken.port))[2]


def test_world_file_carries_before_and_after_for_declared_worlds(shop: Path) -> None:
    (shop / "shop_world.py").write_text(
        "from viewportai.evals import world\n\nshop = world('shop', state={'refunds': {}, 'open': True})\n"
    )
    (shop / "pyproject.toml").write_text(
        '[tool.viewport.evals]\nagent = "shop_agent:run"\nworlds = { shop = "shop_world:shop" }\n'
    )
    (shop / "evals" / "shop.yaml").write_text("id: w\ninput: 'r:A-1'\nworld: { shop: {} }\nallow_empty: true\n")
    assert cli(shop, "run", "--mode", "live")[0] == 0
    doc = read(only_run(shop) / "cases" / "w" / "attempt-1.world.json")
    valid("world", doc)
    assert doc["worlds"]["shop"]["before"] == {"refunds": {}, "open": True}
    assert doc["worlds"]["shop"]["after"] == {"refunds": {"A-1-0": {"order_id": "A-1"}}, "open": True}


def test_shipped_bundle_resolution(tmp_path: Path) -> None:
    from viewportai.evals.results import _cli
    from viewportai.evals.results._cli import NO_BUNDLE_HINT, shipped_bundle

    bundle = tmp_path / "_viewer"
    assert shipped_bundle(str(bundle)) is None  # dev checkout before `make build`
    bundle.mkdir()
    assert shipped_bundle(str(bundle)) is None  # a directory without index.html is not a bundle
    (bundle / "index.html").write_text("<!doctype html>")
    assert shipped_bundle(str(bundle)) == str(bundle)
    # The default is the package data dir next to the results package, shipped in the wheel.
    assert Path(_cli.SHIPPED_BUNDLE) == Path(_cli.__file__).resolve().parent / "_viewer"
    # Dogfood finding 11: a git install has no bundle; the note says how to build one or pass one.
    assert "make build-dist" in NO_BUNDLE_HINT
    assert "cd viewer && corepack pnpm run build && node ../scripts/copy-viewer.mjs" in NO_BUNDLE_HINT
    assert "viewport-evals ui --bundle <dir>" in NO_BUNDLE_HINT
    assert len(NO_BUNDLE_HINT.splitlines()) == 3 and NO_BUNDLE_HINT.endswith(")\n")


def test_ui_command_falls_back_to_the_placeholder_with_a_hint(
    served: dict[str, Path], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from viewportai.evals.results import _cli

    monkeypatch.setattr(_cli, "SHIPPED_BUNDLE", str(tmp_path / "missing"))
    out, err = StringIO(), StringIO()
    stop = threading.Event()
    io = CliIo(stdout=out, stderr=err, cwd=str(served["dir"]), env={})
    t = threading.Thread(
        target=_cli.ui_command, args=([str(served["dir"]), "--port", "0"], io), kwargs={"stop": stop}, daemon=True
    )
    t.start()
    for _ in range(200):
        if "127.0.0.1:" in out.getvalue():
            break
        time.sleep(0.01)
    port = int(out.getvalue().split("127.0.0.1:")[1].split("/")[0])
    assert "The viewer is not bundled" in get(port, "/")[2]
    stop.set()
    t.join(5)
    assert err.getvalue() == _cli.NO_BUNDLE_HINT


def test_server_start_skips_reverse_dns(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """HTTPServer.server_bind calls socket.getfqdn, which can hang on slow DNS; ui must not wait on it."""
    from viewportai.evals.results._server import ResultsServer

    def boom(*_args: object) -> str:
        raise AssertionError("getfqdn must not be called")

    monkeypatch.setattr(socket, "getfqdn", boom)
    server = ResultsServer(str(tmp_path), port=0)
    try:
        assert server.url.startswith("http://127.0.0.1:")
    finally:
        server.httpd.server_close()
