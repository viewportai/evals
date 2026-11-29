"""Release gate: nothing a run writes or reports holds a secret, in any mode. Results files, every reporter and every
exporter get trajectories masked with the fixtures' patterns and the ``redact_trajectory`` hook (TypeScript:
ts/test/masking.test.ts)."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from viewportai.core import emit

from viewportai.evals import LoadedCase, MemoryFixtureStore, resolve_config, run_cases
from viewportai.evals.reporters import (
    BaseReporter,
    github_reporter,
    json_reporter,
    junit_reporter,
    markdown_reporter,
    pretty_reporter,
    reporter_for,
)

KEY = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2"
HOOKED = "hunter2-only-the-hook-knows"
ENV = json.loads((Path(__file__).parents[2] / "spec" / "exporters" / "langfuse.golden.json").read_text())["env"]


def agent(_inp: Any) -> str:
    emit({"type": "model_call", "model": "m"})
    emit(
        {"type": "tool_call", "tool_name": "lookup", "args": {"api_key": KEY, "note": HOOKED}, "result": {"echo": KEY}}
    )
    return f"done with {KEY} and {HOOKED}"


def hook(t: dict[str, Any]) -> dict[str, Any]:
    return json.loads(json.dumps(t).replace(HOOKED, "[hooked]"))


@pytest.mark.parametrize("mode", ["live", "replay", "auto"])
def test_masks_results_reporters_and_exporters_outside_record(
    mode: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    config = resolve_config(agent=agent, replay={"redact_trajectory": hook})
    store = MemoryFixtureStore()
    lc = LoadedCase(case={"id": "leak", "input": "hi", "expect": {"output": "nope"}}, file=str(tmp_path / "c.yaml"))
    # Replay and auto need a fixture: record one first (record mode already masked before this fix).
    if mode != "live":
        run_cases([lc], config=config, mode="record", store=store, ci=False)
    out = io.StringIO()
    summary = tmp_path / "summary.md"
    bodies: list[str] = []

    def fake(request: httpx.Request) -> httpx.Response:
        bodies.append(request.content.decode())
        return httpx.Response(200, json={})

    exporter = reporter_for("langfuse", out=out, env=ENV)
    exporter.opts.transport = httpx.MockTransport(fake)  # type: ignore[attr-defined]
    exporter.opts.sleep = lambda _s: None  # type: ignore[attr-defined]
    live: list[Any] = []

    class Spy(BaseReporter):
        name = "spy"

        def attempt_start(self, _c: Any, _n: int, header: Any) -> None:
            live.append(header)

        def event(self, _c: Any, _n: int, event: Any) -> None:
            live.append(event)

        def on_case_done(self, verdict: Any) -> None:
            live.append(verdict)

    report = run_cases(
        [lc],
        config=config,
        mode=mode,  # type: ignore[arg-type]
        store=store,
        ci=False,
        results=str(tmp_path / "results"),
        reporters=[
            Spy(),
            json_reporter(out=out),
            junit_reporter(out=out),
            markdown_reporter(out=out),
            pretty_reporter(out=out, color=False),
            github_reporter(out=out, env={"GITHUB_STEP_SUMMARY": str(summary)}),
            exporter,
        ],
    )
    assert report["counts"]["fail"] == 1
    assert bodies
    everything = "\n".join(
        [
            *(f.read_text("utf-8") for f in (tmp_path / "results").rglob("*") if f.is_file()),
            summary.read_text("utf-8"),
            out.getvalue(),
            *bodies,
            json.dumps(live, default=str),
            json.dumps(report, default=str),
        ]
    )
    assert "done with" in everything
    assert KEY not in everything
    assert HOOKED not in everything
