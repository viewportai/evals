"""Every spec/conformance vector: Python output equals the pinned ``expected`` (TypeScript produced it)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from viewportai.core import stable_json
from viewportai.core.yaml import load_yaml

from viewportai.evals._conformance import emit_lines, main, run_conformance
from viewportai.evals._fake_secrets import expand_fakes

ROOT = Path(__file__).resolve().parents[2] / "spec" / "conformance"


def expected_by_id() -> dict[str, Any]:
    out: dict[str, Any] = {}
    for kind in ("verdicts", "runner", "worlds", "diff", "import", "replay"):
        for p in sorted((ROOT / kind).rglob("*.yaml")):
            rel = p.relative_to(ROOT).as_posix()
            vectors: list[dict[str, Any]] = (
                expand_fakes(load_yaml(p.read_text(encoding="utf-8")).value).get("vectors") or []
            )
            for v in vectors:
                out[f"{rel}#{v['name']}"] = v.get("expected")
    for p in sorted((ROOT / "fixtures").glob("*.fixture.json")):
        out[p.relative_to(ROOT).as_posix()] = p.read_text(encoding="utf-8")
    for sub in ("valid", "invalid"):
        for p in sorted((ROOT / "load" / sub).glob("*.yaml")):
            exp = p.parent / (p.stem + ".expected.json")
            out[p.relative_to(ROOT).as_posix()] = json.loads(exp.read_text(encoding="utf-8")) if exp.exists() else None
    return out


EXPECTED = expected_by_id()
OUTPUTS = {o["id"]: o["output"] for o in __import__("asyncio").run(run_conformance(ROOT))}


def test_every_vector_ran_and_none_pending() -> None:
    assert set(OUTPUTS) == set(EXPECTED)
    assert [k for k, v in EXPECTED.items() if v is None] == []


@pytest.mark.parametrize("vector_id", sorted(EXPECTED))
def test_vector(vector_id: str) -> None:
    assert stable_json(OUTPUTS[vector_id], indent=2) == stable_json(EXPECTED[vector_id], indent=2)


def test_emit_format(capsys: pytest.CaptureFixture[str]) -> None:
    assert main([str(ROOT)]) == 0
    out = capsys.readouterr().out
    assert out.endswith("\n")
    assert out.count("\n") == len(EXPECTED)
    assert emit_lines([{"id": "a", "output": 1}]) == '{"id":"a","output":1}\n'
