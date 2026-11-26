"""Model matrix and flake summaries against the shared fixture in spec/matrix (TypeScript checks the same file)."""

from __future__ import annotations

import json
from pathlib import Path

from viewportai.evals._matrix import classify_flake, flake_counts, flake_line, model_summary, models_table

FIXTURE = json.loads((Path(__file__).parents[2] / "spec" / "matrix" / "summary.json").read_text(encoding="utf-8"))


def test_the_matrix_summary_matches_the_shared_fixture() -> None:
    rows = model_summary(FIXTURE["verdicts"], FIXTURE["models"])
    want = FIXTURE["expected"]
    assert rows == want["rows"]
    assert flake_counts(FIXTURE["verdicts"]) == want["flakes"]
    assert models_table(rows) == want["table"]
    assert [flake_line(v) for v in FIXTURE["verdicts"] if v.get("flake")] == want["flake_lines"]


def test_a_failure_is_flaky_when_any_rerun_passes() -> None:
    assert classify_flake(1, 3) == {"status": "flaky", "passes": 1, "reruns": 3}
    assert classify_flake(0, 3)["status"] == "regressed"
