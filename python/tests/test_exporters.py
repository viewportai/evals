"""Score exporters: request goldens shared with TypeScript (spec/exporters/*.golden.json), retries, failure modes.
Set VIEWPORT_UPDATE_GOLDENS=1 to rewrite the goldens (then review the diff and run the TypeScript suite)."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path
from typing import Any

import httpx
import pytest
from viewportai.core import stable_json

from viewportai.evals import ViewportEvalsError
from viewportai.evals.reporters import reporter_for
from viewportai.evals.reporters._exporters import case_scores, uuid_of

SPEC = Path(__file__).resolve().parents[2] / "spec" / "exporters"
REPORT = json.loads((SPEC / "report.json").read_text())
ENV = {
    "LANGFUSE_PUBLIC_KEY": "pk-lf-test",
    "LANGFUSE_SECRET_KEY": "sk-lf-test",
    "LANGFUSE_BASE_URL": "http://fake.test",
    "BRAINTRUST_API_KEY": "bt-test",
    "BRAINTRUST_API_URL": "http://fake.test",
    "LANGSMITH_API_KEY": "ls-test",
    "LANGSMITH_ENDPOINT": "http://fake.test",
    "PHOENIX_API_KEY": "px-test",
    "PHOENIX_BASE_URL": "http://fake.test",
}
HEADERS = ("authorization", "content-type", "x-api-key", "x-langfuse-ingestion-version")
RESPONSES = {
    "/v1/project": {"id": "proj-1"},
    "/v1/experiment": {"id": "exp-1"},
    "/api/v2/sessions": {"id": "00000000-0000-8000-8000-000000000001"},
}


class Fake:
    def __init__(self, fail: list[int] | None = None) -> None:
        self.requests: list[httpx.Request] = []
        self.fail = list(fail or [])

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail:
            return httpx.Response(self.fail.pop(0), json={"error": "nope"})
        return httpx.Response(200, json=RESPONSES.get(request.url.path, {}))

    def recorded(self) -> list[dict[str, Any]]:
        return [
            {
                "method": r.method,
                "path": r.url.raw_path.decode(),
                "headers": {h: r.headers[h] for h in HEADERS if h in r.headers},
                "body": json.loads(r.content),
            }
            for r in self.requests
        ]


def export(name: str, fake: Fake, **kw: Any) -> str:
    out = io.StringIO()
    r = reporter_for(name, out=out, env=kw.pop("env", ENV), strict_export=kw.pop("strict", False))
    r.opts.run_id = "run-1"  # type: ignore[attr-defined]
    r.opts.now = lambda: 1767225600000  # type: ignore[attr-defined]
    r.opts.transport = httpx.MockTransport(fake)  # type: ignore[attr-defined]
    r.opts.sleep = lambda _s: None  # type: ignore[attr-defined]
    r.on_run_end(REPORT)
    return out.getvalue()


@pytest.mark.parametrize("name", ["langfuse", "braintrust", "langsmith", "phoenix"])
def test_requests_match_the_shared_golden(name: str) -> None:
    fake = Fake()
    out = export(name, fake)
    assert "exported 3 cases" in out
    golden_path = SPEC / f"{name}.golden.json"
    if os.environ.get("VIEWPORT_UPDATE_GOLDENS"):
        golden_path.write_text(stable_json({"env": ENV, "requests": fake.recorded()}, indent=2) + "\n")
    golden = json.loads(golden_path.read_text())
    recorded = fake.recorded()
    assert [(r["method"], r["path"], r["headers"]) for r in recorded] == [
        (g["method"], g["path"], g["headers"]) for g in golden["requests"]
    ]
    for raw, g in zip(fake.requests, golden["requests"], strict=True):
        assert raw.content == stable_json(g["body"]).encode()  # byte-identical in both languages


def test_scores_follow_the_contract() -> None:
    scores = case_scores(REPORT["verdicts"][1])
    assert [(s.name, s.value) for s in scores] == [
        ("viewport.passed", 0),
        ("viewport.pass_rate", 1 / 3),
        ("output", 1 / 3),
    ]
    assert scores[2].comment == 'output: expected to contain "R-", got "no"'
    happy = case_scores(REPORT["verdicts"][0])
    assert [s.name for s in happy] == [
        "viewport.passed",
        "viewport.pass_rate",
        "tools.exactly",
        "tools.exactly:score",
        "output",
        "output:score",
    ]
    assert uuid_of("run-1/flaky") == "a615a606-5538-8085-a6ed-5a2744d62a24"  # pinned: TypeScript derives the same id


def test_retries_then_succeeds_and_failures_are_not_fatal() -> None:
    fake = Fake(fail=[503, 429])
    assert "exported" in export("phoenix", fake)
    assert len(fake.requests) == 4  # two retries, then the spans and annotations calls
    bad = Fake(fail=[400])
    out = export("phoenix", bad)
    assert "phoenix export failed (results are unaffected)" in out and len(bad.requests) == 1
    with pytest.raises(ViewportEvalsError) as err:
        export("phoenix", Fake(fail=[500, 500, 500]), strict=True)
    assert err.value.code == "evals.export_failed"
    assert "set LANGFUSE_PUBLIC_KEY" in export("langfuse", Fake(), env={})
    with pytest.raises(ViewportEvalsError):
        export("braintrust", Fake(), env={}, strict=True)
    assert "set LANGSMITH_API_KEY" in export("langsmith", Fake(), env={})


def test_requests_carry_the_timeout_default_30s_as_a_total_deadline() -> None:
    seen: list[dict[str, float]] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request.extensions["timeout"])
        raise httpx.ReadTimeout("timed out", request=request)

    for timeout_ms, expected in ((None, 30.0), (20, 0.02)):
        r = reporter_for("phoenix", out=io.StringIO(), env=ENV, strict_export=True)
        r.opts.transport = httpx.MockTransport(record)  # type: ignore[attr-defined]
        r.opts.sleep = lambda _s: None  # type: ignore[attr-defined]
        if timeout_ms is not None:
            r.opts.timeout_ms = timeout_ms  # type: ignore[attr-defined]
        seen.clear()
        with pytest.raises(ViewportEvalsError, match="ReadTimeout"):
            r.on_run_end(REPORT)
        assert len(seen) == 3
        # Every wait is bounded by the time left of the total deadline: the full budget, less what already passed.
        assert seen[0] == pytest.approx(dict.fromkeys(("connect", "read", "write", "pool"), expected), abs=0.01)


def test_otel_reporter_emits_one_span_per_case() -> None:
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    r = reporter_for("otel", env={})
    r.opts.run_id = "run-1"  # type: ignore[attr-defined]
    r.opts.now = lambda: 1767225600000  # type: ignore[attr-defined]
    from opentelemetry import trace as ot

    ot.set_tracer_provider(provider)
    r.on_run_end(REPORT)
    spans = exporter.get_finished_spans()
    assert [s.name for s in spans] == ["viewport.evals.case"] * 3
    attrs = dict(spans[1].attributes or {})
    assert attrs["viewport.evals.case.id"] == "flaky"
    assert attrs["viewport.evals.score.viewport.pass_rate"] == 1 / 3
    assert spans[2].status.status_code.name == "ERROR"


def test_a_dripping_response_cannot_outlive_the_total_deadline() -> None:
    import time

    class Drip(httpx.SyncByteStream):
        def __iter__(self):  # type: ignore[override]
            for _ in range(40):
                time.sleep(0.02)
                yield b" "

    def slow(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=Drip(), request=request)

    r = reporter_for("phoenix", out=io.StringIO(), env=ENV, strict_export=True)
    r.opts.transport = httpx.MockTransport(slow)  # type: ignore[attr-defined]
    r.opts.sleep = lambda _s: None  # type: ignore[attr-defined]
    r.opts.timeout_ms = 100  # type: ignore[attr-defined]
    started = time.monotonic()
    with pytest.raises(ViewportEvalsError, match="ReadTimeout"):
        r.on_run_end(REPORT)
    # Three attempts of at most ~100ms each, not three times the 800ms drip.
    assert time.monotonic() - started < 1.0
