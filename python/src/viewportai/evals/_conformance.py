"""Runs spec/conformance vectors and prints normalized outputs, byte-identical to ts/src/conformance.ts.

``python -m viewportai.evals._conformance <root>`` prints one stable JSON line per vector (the emit format that
scripts/conformance.mjs diffs against TypeScript). See spec/conformance/README.md.
"""

from __future__ import annotations

import asyncio
import contextlib
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

from viewportai.core import JudgeVerdict, SpecError, SpecIssue, emit, parse_duration, stable_json
from viewportai.core.yaml import load_yaml

from ._case.load import LoadedCase, parse_case_file
from ._config import CaseInput, resolve_config
from ._diff import run_diff_vector
from ._expect.evaluate import PLUGIN_REGISTRY
from ._expect.plugins import AssertionPlugin, Outcome
from ._fake_secrets import expand_fakes
from ._fixture import MemoryFixtureStore, case_hash, format_fixture, judgment_key, parse_fixture
from ._import._conformance import run_import_vector
from ._replay._conformance import run_replay_vector
from ._run.runner import RunOptions, Verdict, arun_case, is_ci, named_error
from ._world._conformance import CONFORMANCE_WORLDS, run_world_vector
from .clock import current_simulated_clock
from .judges import fake_judge


def _throw(_t: object, _o: object) -> bool:
    raise Exception("kaput")


def _options(_t: object, options: object) -> bool | Outcome:
    o: Mapping[str, Any] = options if isinstance(options, Mapping) else {}  # pyright: ignore[reportUnknownVariableType]
    if "message" not in o:
        return Outcome(o.get("pass") is True)
    return Outcome(o.get("pass") is True, o["message"])


CONFORMANCE_PLUGINS: dict[str, AssertionPlugin] = {
    "conformance/pass": lambda _t, _o: True,  # pyright: ignore[reportUnknownLambdaType]
    "conformance/fail": lambda _t, _o: False,  # pyright: ignore[reportUnknownLambdaType]
    "conformance/throw": _throw,
    "conformance/options": _options,
}


class _Frozen:
    """Every timestamp is 2026-01-01T00:00:00.000Z and every wall-clock latency is 0."""

    def now(self) -> float:
        return 1767225600000.0

    async def sleep(self, ms: float) -> None:
        """Never resolves: a frozen clock never reaches a deadline."""
        await asyncio.Event().wait()


FROZEN = _Frozen()
FIXTURE_PATH = "conformance/__fixtures__/v.fixture.json"


def normalize_verdict(v: Verdict) -> dict[str, Any]:
    """The verdict without timing, file, mode and trajectories."""
    rest = {k: x for k, x in v.items() if k not in ("duration_ms", "file", "mode")}
    rest["runs"] = [{k: x for k, x in r.items() if k != "trajectory"} for r in v["runs"]]
    return rest


def _judges(script: object) -> dict[str, Any]:
    if not isinstance(script, list):
        return {}
    items = cast("list[dict[str, Any]]", script)
    return {"default": fake_judge([JudgeVerdict(**s) for s in items])}


def _validated(c: Mapping[str, Any]) -> dict[str, Any]:
    return parse_case_file(stable_json(c), "v.yaml")[0].case


async def _verdict_vector(file: Mapping[str, Any], v: Mapping[str, Any]) -> object:
    trajectories: list[Any] = v.get("trajectories", file.get("trajectories")) or []
    c = {
        **_validated(v.get("case") or {"id": "v", "input": "x", "expect": v.get("expect", {})}),
        "runs": max(1, len(trajectories)),
    }
    config = resolve_config(
        pricing=file.get("prices"),
        assertions=CONFORMANCE_PLUGINS,
        judges=_judges(v.get("judge", file.get("judge"))),
        worlds=CONFORMANCE_WORLDS,
    )
    store = MemoryFixtureStore({FIXTURE_PATH: {"id": c["id"], "runs": [{"trajectory": t} for t in trajectories]}})
    verdict = await arun_case(
        LoadedCase(c, "conformance/v.yaml", 0),
        RunOptions(config=config, mode="rescore", store=store, ci=False, clock=FROZEN),
    )
    return normalize_verdict(verdict)


CONFORMANCE_REGISTRY = "conformance: plugins come from the harness"


def _stamped(e: Mapping[str, Any]) -> Mapping[str, Any]:
    """On a case clock, a scripted event without ``started_at`` gets the simulated now."""
    clock = current_simulated_clock()
    return e if clock is None or "started_at" in e else {**e, "started_at": clock.iso()}


@dataclass
class _Script:
    steps: list[Mapping[str, Any]]
    calls: int = 0
    inputs: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    background: set[asyncio.Task[None]] = field(default_factory=set[asyncio.Task[None]])

    async def __call__(self, case_input: CaseInput) -> object:
        self.calls += 1
        self.inputs.append(
            {"episode": case_input.episode, "turn": case_input.turn, "prompt": case_input.prompt,
             "event": case_input.event}
        )  # fmt: skip
        if not self.steps:
            raise named_error("ScriptExhausted", "script exhausted")
        step = self.steps.pop(0)
        later: Mapping[str, Any] | None = step.get("later")
        if later is not None:

            async def run_later(spec: Mapping[str, Any] = later) -> None:
                await asyncio.sleep(parse_duration(spec["after"]) / 1000)
                later_events: list[Mapping[str, Any]] = spec.get("events") or []
                for e in later_events:
                    emit(_stamped(e))

            task = asyncio.ensure_future(run_later())
            self.background.add(task)
            task.add_done_callback(self.background.discard)
        if step.get("wait") is not None:
            await asyncio.sleep(parse_duration(step["wait"]) / 1000)
        calls: list[Mapping[str, Any]] = step.get("calls") or []
        for call in calls:
            # A framework hands tool errors to the model; the script swallows them the same way.
            with contextlib.suppress(Exception):
                await case_input.worlds[call["world"]].tool(call["tool"]).execute(call.get("args") or {})
        evs: list[Mapping[str, Any]] = step.get("events") or []
        for e in evs:
            emit(_stamped(e))
        if step.get("crash"):
            raise named_error(step["crash"]["type"], step["crash"]["message"])
        return step.get("output")


_TIMELINE_KEYS = ("type", "tool_name", "episode_id", "turn", "started_at", "wait_id", "wait_for", "until", "waited_ms")


def _fixture_view(f: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": f["id"],
        "case_hash": f.get("case_hash"),
        "runs": [
            {
                "output": r["trajectory"].get("output"),
                "events": [e["type"] for e in r["trajectory"]["events"]],
                "error": r["trajectory"].get("error"),
                **({"source": r["source"]} if "source" in r else {}),
                **({"baseline": [e["type"] for e in r["baseline"]["events"]]} if "baseline" in r else {}),
            }
            for r in f["runs"]
        ],
    }
    if "judgments" in f:
        out["judgments"] = f["judgments"]
    return out


async def _runner_vector(v: Mapping[str, Any]) -> object:
    c = _validated(v["case"])
    agent = _Script(list(v.get("agent") or []))
    files: dict[str, Any] = {}
    if v.get("fixture") is not None:
        fx = dict(v["fixture"])
        hash_from_case = fx.pop("hash_from_case", None)
        cached = fx.pop("cached_judgments", None)
        f: dict[str, Any] = {"id": c["id"], "runs": [], **fx}
        if hash_from_case:
            f["case_hash"] = case_hash(c)
        if cached is not None:
            judgments: dict[str, Any] = {}
            for item in cached:
                j = {k: x for k, x in item.items() if k not in ("rubric", "threshold", "value")}
                judgments[judgment_key(j["judge"], item["rubric"], item.get("threshold"), item.get("value"))] = j
            f["judgments"] = judgments
        files[FIXTURE_PATH] = f
    store = MemoryFixtureStore(files)
    before = store.files.get(FIXTURE_PATH)
    config = resolve_config(
        agent=agent, assertions=CONFORMANCE_PLUGINS, judges=_judges(v.get("judge")), worlds=CONFORMANCE_WORLDS
    )
    ci = is_ci(v.get("env") or {})
    verdict = await arun_case(
        LoadedCase(c, "conformance/v.yaml", 0),
        RunOptions(config=config, mode=v["mode"], store=store, ci=ci, clock=FROZEN),
    )
    after = store.files.get(FIXTURE_PATH)
    out: dict[str, Any] = {
        "verdict": normalize_verdict(verdict),
        "calls": agent.calls,
        "fixture_written": after is not before,
    }
    if v.get("trace"):
        out["inputs"] = agent.inputs
        runs: list[dict[str, Any]] = cast("list[dict[str, Any]]", verdict.get("runs") or [])
        out["timeline"] = [
            [
                {k: e[k] for k in _TIMELINE_KEYS if k in e}
                for e in cast("list[dict[str, Any]]", r["trajectory"]["events"])
            ]
            for r in runs
        ]
    if after is not before and after is not None:
        out["fixture"] = _fixture_view(after)
    return out


def _issue_view(i: SpecIssue) -> dict[str, Any]:
    out: dict[str, Any] = {"code": i.code, "path": i.path, "message": i.message}
    if i.suggestion is not None:
        out["suggestion"] = i.suggestion
    if i.line is not None:
        out["line"] = i.line
    if i.column is not None:
        out["column"] = i.column
    return out


def _load_vector(text: str, name: str) -> object:
    try:
        loaded = parse_case_file(text, name)
        warnings = [_issue_view(w) for lc in loaded for w in lc.warnings]
        cases = [lc.case for lc in loaded]
        return {"cases": cases, "warnings": warnings} if warnings else {"cases": cases}
    except SpecError as err:
        return {"issues": [_issue_view(i) for i in err.issues]}


def _files(d: Path, suffix: str, *, recursive: bool = True) -> list[Path]:
    if not d.is_dir():
        return []
    it = d.rglob(f"*{suffix}") if recursive else d.glob(f"*{suffix}")
    return [p for p in it if p.is_file() and p.name != "README.yaml"]


def _rel(root: Path, p: Path) -> str:
    return p.relative_to(root).as_posix()


async def run_conformance(root: str | Path) -> list[dict[str, Any]]:
    """Every vector under ``root`` (spec/conformance), in the order TypeScript emits them."""
    base = Path(root)
    registry = PLUGIN_REGISTRY[0]
    PLUGIN_REGISTRY[0] = CONFORMANCE_REGISTRY  # the same evals.plugin_not_found text in both languages
    try:
        return await _run_conformance(base)
    finally:
        PLUGIN_REGISTRY[0] = registry


async def _run_conformance(base: Path) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for kind in ("verdicts", "runner", "worlds", "diff", "import", "replay"):
        for path in sorted(_files(base / kind, ".yaml"), key=lambda p: _rel(base, p)):
            rel = _rel(base, path)
            file: Mapping[str, Any] = expand_fakes(load_yaml(path.read_text(encoding="utf-8"), file=rel).value)
            vectors: list[Mapping[str, Any]] = file.get("vectors") or []
            for v in vectors:
                if kind == "diff":
                    output: object = run_diff_vector(v)
                elif kind == "import":
                    output = run_import_vector(path, v)
                elif kind == "replay":
                    output = run_replay_vector(v)
                else:
                    output = await (
                        _verdict_vector(file, v)
                        if kind == "verdicts"
                        else _runner_vector(v)
                        if kind == "runner"
                        else run_world_vector(v)
                    )
                out.append({"id": f"{rel}#{v['name']}", "output": output})
    for path in sorted(_files(base / "fixtures", ".fixture.json", recursive=False), key=lambda p: _rel(base, p)):
        rel = _rel(base, path)
        out.append({"id": rel, "output": format_fixture(parse_fixture(path.read_text(encoding="utf-8"), rel))})
    for sub in ("valid", "invalid"):
        for path in sorted(_files(base / "load" / sub, ".yaml"), key=lambda p: _rel(base, p)):
            rel = _rel(base, path)
            out.append({"id": rel, "output": _load_vector(path.read_text(encoding="utf-8"), path.name)})
    return out


def emit_lines(outputs: list[dict[str, Any]]) -> str:
    return "".join(stable_json({"id": o["id"], "output": o["output"]}) + "\n" for o in outputs)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    root = args[0] if args else "spec/conformance"
    sys.stdout.write(emit_lines(asyncio.run(run_conformance(root))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
