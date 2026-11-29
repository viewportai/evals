from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import httpx
import pytest
from viewportai.core import emit

from fake_upstream import FakeUpstream
from viewportai.evals import (
    CaseInput,
    LoadedCase,
    MemoryFixtureStore,
    RunOptions,
    arun_cases,
    load_cases,
    resolve_config,
    run_case,
    run_cases,
)
from viewportai.evals._case.files import find_case_files
from viewportai.evals._errors import CaseLoadError
from viewportai.evals._run.runner import AGENT_RETURNED_FUNCTION, default_mode, is_ci, required_passes


def model_call(model: str = "m") -> dict[str, Any]:
    return {"type": "model_call", "model": model, "usage": {"input_tokens": 10, "output_tokens": 5}}


def case(**kw: Any) -> LoadedCase:
    return LoadedCase({"id": "c", "input": "hi", **kw}, "evals/c.yaml", 0)


def test_live_async_agent_and_prompt_agent() -> None:
    async def agent(inp: CaseInput) -> str:
        emit(model_call())
        emit({"type": "tool_call", "tool_name": "lookup", "args": {"id": inp.prompt}})
        return f"ok {inp.turn}"

    v = run_case(
        case(expect={"tools": ["lookup"], "output": {"contains": "ok"}}),
        RunOptions(config=resolve_config(agent=agent), mode="live"),
    )
    assert v["status"] == "pass", v
    assert v["runs"][0]["stats"]["tools"] == ["lookup"]

    def plain(prompt: str) -> str:
        emit(model_call())
        return prompt.upper()

    v = run_case(case(expect={"output": "HI"}), RunOptions(config=resolve_config(agent=plain), mode="live"))
    assert v["status"] == "pass"


def test_multi_turn_history_and_session() -> None:
    seen: list[list[dict[str, str]]] = []

    def agent(inp: CaseInput) -> str:
        emit(model_call())
        inp.session["n"] = inp.session.get("n", 0) + 1
        seen.append(inp.history)
        return f"turn {inp.turn} n={inp.session['n']}"

    lc = case(
        input={"messages": [{"role": "system", "content": "s"}], "turns": ["a", "b"], "context": {"x": 1}},
        expect={"output": "turn 1 n=2"},
    )
    v = run_case(lc, RunOptions(config=resolve_config(agent=agent), mode="live"))
    assert v["status"] == "pass", v
    assert [m["role"] for m in seen[1]] == ["system", "user", "assistant", "user"]


def test_timeout_and_retries() -> None:
    async def slow(_inp: CaseInput) -> str:
        await asyncio.sleep(1)
        return "late"

    v = run_case(case(timeout_ms=20), RunOptions(config=resolve_config(agent=slow), mode="live"))
    assert v["status"] == "fail"
    assert v["runs"][0]["assertions"][0]["message"] == "agent failed: TimeoutError: timed out after 20ms"

    calls = 0

    def flaky(_inp: CaseInput) -> str:
        nonlocal calls
        calls += 1
        emit(model_call())
        if calls < 3:
            raise RuntimeError("boom")
        return "ok"

    v = run_case(case(retries=2), RunOptions(config=resolve_config(agent=flaky), mode="live"))
    assert v["status"] == "pass"
    assert v["runs"][0]["retries"] == 2

    def sync_slow(_inp: CaseInput) -> str:
        import time

        time.sleep(0.2)
        return "x"

    v = run_case(case(timeout_ms=20), RunOptions(config=resolve_config(agent=sync_slow), mode="live"))
    assert v["status"] == "fail"


def test_record_replay_through_http(tmp_path: Path, upstream: FakeUpstream) -> None:
    def agent(inp: CaseInput) -> str:
        emit(model_call())
        with httpx.Client() as c:
            return str(c.post(f"{upstream.url}/v1/messages", json={"messages": [inp.prompt]}).json()["echo"])

    cfg = resolve_config(agent=agent, replay={"hosts": [upstream.host]})
    lc = LoadedCase({"id": "c", "input": "hi", "expect": {"output": {"contains": "hi"}}}, str(tmp_path / "c.yaml"), 0)
    v = run_case(lc, RunOptions(config=cfg, mode="auto", ci=False))
    assert v["status"] == "pass" and v["runs"][0]["recorded"]
    assert (tmp_path / "__fixtures__" / "c.fixture.json").exists()
    upstream.close()
    v = run_case(lc, RunOptions(config=cfg, mode="replay", ci=True))
    assert v["status"] == "pass", v
    assert not v["runs"][0]["recorded"]
    changed = LoadedCase({**lc.case, "input": "bye"}, lc.file, 0)
    v = run_case(changed, RunOptions(config=cfg, mode="replay", ci=True))
    assert v["error"]["code"] == "evals.fixture_stale"
    v = run_case(changed, RunOptions(config=cfg, mode="replay", ci=False))
    assert v["error"]["code"] == "evals.recording_miss"


def test_agent_returning_a_trajectory_and_errors() -> None:
    def agent(_inp: CaseInput) -> dict[str, Any]:
        return {
            "$schema": "https://getviewport.com/schemas/trajectory/v1.json",
            "events": [model_call()],
            "error": {"type": "RateLimitError", "message": "429"},
        }

    v = run_case(
        case(expect={"error": {"type": "RateLimitError"}}), RunOptions(config=resolve_config(agent=agent), mode="live")
    )
    assert v["status"] == "pass", v
    v = run_case(case(agent="nope"), RunOptions(config=resolve_config(agent=agent), mode="live"))
    assert v["error"]["code"] == "evals.agent_not_found"


def test_run_cases_report_and_files(tmp_path: Path) -> None:
    (tmp_path / "evals").mkdir()
    (tmp_path / "evals" / "a.yaml").write_text("input: hi\nexpect: { output: hi }\n")
    (tmp_path / "evals" / "suite.yaml").write_text(
        "defaults: { tags: [s] }\ncases:\n"
        "  - { id: b, input: x, skip: later }\n"
        "  - { id: c, input: x, xfail: known, expect: { output: nope } }\n"
    )
    (tmp_path / "evals" / "__fixtures__").mkdir()
    (tmp_path / "evals" / "__fixtures__" / "ignored.yaml").write_text("bad")
    cases = load_cases(cwd=tmp_path)
    assert [c.case["id"] for c in cases] == ["a", "b", "c"]
    assert len(find_case_files(str(tmp_path / "evals" / "*.yaml"))) == 2

    def agent(prompt: str) -> str:
        return prompt

    report = run_cases(cases, RunOptions(config=resolve_config(agent=agent), mode="live", concurrency=2))
    assert report["counts"] == {"pass": 1, "fail": 0, "error": 0, "skip": 1, "xfail": 1, "xpass": 0}
    assert report["ok"] is True
    assert report["verdicts"][1]["reason"] == "later"
    report2 = asyncio.run(arun_cases(cases[:1], RunOptions(config=resolve_config(agent=agent), mode="live")))
    assert report2["tool"]["language"] == "python"


def test_load_errors_are_positioned(tmp_path: Path) -> None:
    (tmp_path / "a.yaml").write_text("input: hi\nexpect:\n  tool: [x]\n")
    (tmp_path / "b.yaml").write_text("id: a\ninput: hi\n")
    with pytest.raises(CaseLoadError) as err:
        load_cases(["*.yaml"], cwd=tmp_path)
    i = err.value.issues[0]
    assert (i.line, i.column, i.suggestion) == (3, 3, "tools")
    (tmp_path / "a.yaml").write_text("input: hi\n")
    with pytest.raises(CaseLoadError, match="duplicate case id"):
        load_cases(["*.yaml"], cwd=tmp_path)


def test_modes_and_thresholds() -> None:
    assert default_mode({}) == "auto"
    assert default_mode({"CI": "true"}) == "replay"
    assert default_mode({"VIEWPORT_EVALS_MODE": "live"}) == "live"
    with pytest.raises(Exception, match="VIEWPORT_EVALS_MODE"):
        default_mode({"VIEWPORT_EVALS_MODE": "bogus"})
    assert is_ci({"CI": "1"}) and not is_ci({"CI": "false"})
    for off in ("false", "FALSE", "False", " false ", "0", ""):
        assert not is_ci({"CI": off})
    for on in ("true", "TRUE", "1", "yes"):
        assert is_ci({"CI": on})
    assert default_mode({"CI": "FALSE"}) == "auto"
    assert required_passes({"pass_threshold": 0.8}, 5) == 4
    assert required_passes({"min_passes": 2}, 5) == 2


async def test_sync_api_refuses_inside_a_loop() -> None:
    with pytest.raises(Exception, match="arun_cases"):
        run_cases([], RunOptions(config=resolve_config(), mode="live"))


def test_memory_store_judgments_written() -> None:
    from viewportai.core import JudgeVerdict

    from viewportai.evals import fake_judge

    def agent(prompt: str) -> str:
        return "x"

    store = MemoryFixtureStore({})
    cfg = resolve_config(
        agent=agent,
        judges={"default": fake_judge([JudgeVerdict(passed=True, score=0.9)])},
    )
    v = run_case(
        case(expect={"output": {"judge": {"rubric": "ok"}}}),
        RunOptions(config=cfg, mode="record", store=store, ci=True),
    )
    assert v["status"] == "pass"
    assert v["runs"][0]["assertions"][0]["score"] == 0.9
    assert store.files["evals/__fixtures__/c.fixture.json"]["judgments"]


def test_run_cases_keyword_form(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def agent(prompt: str) -> str:
        return prompt

    lc = LoadedCase({"id": "k", "input": "hi", "expect": {"output": "hi"}}, str(tmp_path / "k.yaml"), 0)
    assert run_cases([lc], config=resolve_config(agent=agent), mode="live")["ok"]
    (tmp_path / "pyproject.toml").write_text("[tool.viewport.evals]\n")
    monkeypatch.chdir(tmp_path)
    report = run_cases([lc], mode="live")
    assert report["verdicts"][0]["error"]["code"] == "evals.agent_not_found"


def test_timeout_runs_on_the_injected_clock() -> None:
    from viewportai.core.testing import FakeClock

    clock = FakeClock()

    async def stuck(_inp: CaseInput) -> str:
        await asyncio.sleep(0)
        clock.advance(60_000)  # 60 seconds of fake time pass instantly
        await asyncio.Event().wait()
        return "never"

    import time

    t0 = time.perf_counter()
    v = run_case(case(timeout_ms=60_000), RunOptions(config=resolve_config(agent=stuck), mode="live", clock=clock))
    assert time.perf_counter() - t0 < 5
    assert v["runs"][0]["assertions"][0]["message"] == "agent failed: TimeoutError: timed out after 60000ms"


def test_observer_worlds_gets_initial_and_final_states() -> None:
    async def agent(inp: CaseInput) -> str:
        await inp.worlds["crm"].tool("create_contact").execute({"name": "Ada", "email": "ada@example.com"})
        return "ok"

    seen: list[tuple[int, dict[str, Any]]] = []

    class Observer:
        def attempt_start(self, c: LoadedCase, attempt: int, header: Any) -> None: ...
        def event(self, c: LoadedCase, attempt: int, event: dict[str, Any]) -> None: ...
        def worlds(self, c: LoadedCase, attempt: int, states: dict[str, Any]) -> None:
            seen.append((attempt, states))

    v = run_case(
        case(world={"crm": {"use": "crm"}}, runs=2, allow_empty=True),
        RunOptions(config=resolve_config(agent=agent), mode="live", observer=Observer()),
    )
    assert v["status"] == "pass", v
    assert [a for a, _ in seen] == [1, 2]
    states = seen[0][1]["crm"]
    assert states["initial"]["contacts"] == {}
    assert [c["name"] for c in states["final"]["contacts"].values()] == ["Ada"]


def test_an_unannotated_agent_gets_a_case_input_that_reads_as_its_prompt() -> None:
    seen: list[object] = []

    def agent(inp):  # type: ignore[no-untyped-def]  # pyright: ignore[reportMissingParameterType, reportUnknownParameterType]
        seen.append(inp)  # pyright: ignore[reportUnknownArgumentType]
        return f"echo {inp}"

    config = resolve_config(agent=agent)  # pyright: ignore[reportUnknownArgumentType]
    v = run_case(case(expect={"output": "echo hi"}), RunOptions(config=config, mode="live"))
    assert v["status"] == "pass", v
    assert isinstance(seen[0], CaseInput)


def test_a_registered_factory_fails_with_a_message_that_names_the_mistake() -> None:
    # A common slip: `agent = "app:support_agent"` where support_agent(client) builds the runner instead of running it.
    def factory(_inp: CaseInput) -> object:
        def run(prompt: str) -> str:
            return prompt

        return run

    v = run_case(case(), RunOptions(config=resolve_config(agent=factory), mode="live"))
    assert v["status"] == "fail", v
    messages = [a["message"] for a in v["runs"][0]["assertions"] if not a["passed"]]
    assert any(AGENT_RETURNED_FUNCTION in m for m in messages), messages

    def prompt_agent(prompt: str) -> str:
        return f"echo {prompt}"

    v = run_case(case(expect={"output": "echo hi"}), RunOptions(config=resolve_config(agent=prompt_agent), mode="live"))
    assert v["status"] == "pass", v


def test_model_matrix_runs_each_case_per_model_with_its_own_fixture_and_when_blocks() -> None:
    seen: list[str | None] = []

    def agent(inp: CaseInput) -> str:
        seen.append(inp.model)
        emit({"type": "model_call", "model": inp.model or "?", "usage": {"input_tokens": 100, "output_tokens": 10}})
        return "ok"

    store = MemoryFixtureStore()
    lc = case(
        expect={
            "output": "ok",
            "when": [{"model": "claude-haiku-*", "expect": {"budget": {"tokens": 50}}}],
        }
    )
    report = run_cases(
        [lc],
        config=resolve_config(agent=agent),
        mode="record",
        store=store,
        models=["claude-sonnet-4-6", "claude-haiku-4-5"],
    )
    assert seen == ["claude-sonnet-4-6", "claude-haiku-4-5"]
    assert [(v["model"], v["status"]) for v in report["verdicts"]] == [
        ("claude-sonnet-4-6", "pass"),
        ("claude-haiku-4-5", "fail"),
    ]
    assert [r["model"] for r in report["models"]] == ["claude-sonnet-4-6", "claude-haiku-4-5"]
    assert [r["pass_rate"] for r in report["models"]] == [1, 0]
    assert sorted(store.files) == [
        "evals/__fixtures__/c.claude-haiku-4-5.fixture.json",
        "evals/__fixtures__/c.claude-sonnet-4-6.fixture.json",
    ]
    run = store.files["evals/__fixtures__/c.claude-haiku-4-5.fixture.json"]["runs"][0]["trajectory"]
    assert run["attributes"]["viewport.evals.model"] == "claude-haiku-4-5"


def test_repeat_classifies_failures_flaky_or_regressed() -> None:
    calls = {"n": 0}

    def flaky(_inp: CaseInput) -> str:
        calls["n"] += 1
        emit(model_call())
        return "ok" if calls["n"] % 2 == 0 else "nope"

    def broken(_inp: CaseInput) -> str:
        emit(model_call())
        return "nope"

    store = MemoryFixtureStore()
    lc = case(expect={"output": "ok"})
    report = run_cases([lc], config=resolve_config(agent=flaky), mode="live", store=store, repeat=3)
    v = report["verdicts"][0]
    assert v["status"] == "fail"
    assert v["flake"] == {"status": "flaky", "passes": 2, "reruns": 3}
    assert report["flakes"] == {"flaky": 1, "regressed": 0}
    assert report["ok"]  # a flaky failure does not fail the run
    report = run_cases([lc], config=resolve_config(agent=broken), mode="live", repeat=2)
    assert report["verdicts"][0]["flake"] == {"status": "regressed", "passes": 0, "reruns": 2}
    assert not report["ok"]


def test_a_simulated_user_writes_the_next_turns_until_it_stops() -> None:
    from viewportai.evals.simulate import Conversation

    seen: list[tuple[int, str]] = []

    def agent(inp: CaseInput) -> str:
        emit(model_call())
        seen.append((inp.turn, inp.prompt))
        return f"reply {inp.turn}"

    def customer(c: Conversation) -> str | None:
        assert c.last_reply == f"reply {c.turn - 1}"
        return None if c.turn == 3 else f"follow-up {c.turn}"

    report = run_cases(
        [case(expect={"output": "reply 2", "events": [{"type": "message", "count": 2}]})],
        config=resolve_config(agent=agent),
        mode="live",
        user=customer,
    )
    v = report["verdicts"][0]
    assert v["status"] == "pass", v
    assert seen == [(0, "hi"), (1, "follow-up 1"), (2, "follow-up 2")]
    events = v["runs"][0]["trajectory"]["events"]
    msgs = [e for e in events if e["type"] == "message"]
    assert [(m["content"], m["turn"], m["attributes"]) for m in msgs] == [
        ("follow-up 1", 1, {"simulated": True}),
        ("follow-up 2", 2, {"simulated": True}),
    ]


async def test_converse_and_the_openevals_bridge_inside_trace() -> None:
    from viewportai.evals import converse, trace
    from viewportai.evals.simulate import openevals_user

    def my_simulated_user(trajectory: list[dict[str, Any]], *, thread_id: str, **_kw: Any) -> dict[str, str]:
        # openevals' custom simulated user shape: (trajectory, *, thread_id) -> {"role": "user", "content": ...}
        assert thread_id == "refund-chat"
        return {"role": "user", "content": "refund please" if not trajectory else "thanks"}

    async def agent(text: str) -> str:
        emit(model_call())
        return f"ok: {text}"

    async with trace(fixture=False) as t:
        conv = await converse(agent, openevals_user(my_simulated_user), max_turns=2, case_id="refund-chat")
    assert [m["content"] for m in conv.messages] == ["refund please", "ok: refund please", "thanks", "ok: thanks"]
    simulated = [e for e in t.events if e.type == "message"]
    assert [getattr(e, "content", None) for e in simulated] == ["refund please", "thanks"]


def test_the_default_store_refuses_a_fixtures_directory_symlinked_out_of_the_project(tmp_path: Path) -> None:
    project, elsewhere = tmp_path / "project", tmp_path / "elsewhere"
    (project / "evals").mkdir(parents=True)
    elsewhere.mkdir()
    (project / "evals" / "__fixtures__").symlink_to(elsewhere, target_is_directory=True)

    def agent(_: str) -> str:
        emit(model_call())
        return "ok"

    cfg = resolve_config(agent=agent, root_dir=str(project))
    lc = LoadedCase({"id": "c", "input": "x"}, str(project / "evals" / "c.yaml"), 0)
    v = run_case(lc, RunOptions(config=cfg, mode="record", ci=False))
    assert v["status"] == "error"
    assert "not writing outside the project" in v["error"]["message"]
    assert list(elsewhere.iterdir()) == []


@pytest.mark.parametrize("timeout_ms", [None, 5000])
def test_a_sync_agent_calls_a_sync_core_tool_inside_the_runner(timeout_ms: int | None) -> None:
    # Core d3dfb0e: a plain-def @tool runs in place under a running loop (it raised core.tool_sync_in_loop before).
    from viewportai.core import tool

    @tool
    def lookup_order(order_id: str) -> dict[str, Any]:
        """Look up an order."""
        return {"order_id": order_id, "status": "delivered"}

    def agent(prompt: str) -> str:
        emit(model_call())
        return str(lookup_order(order_id=prompt)["status"])

    extra = {"timeout_ms": timeout_ms} if timeout_ms is not None else {}
    lc = case(input="A-1001", expect={"tools": ["lookup_order"], "output": "delivered"}, **extra)
    v = run_cases([lc], config=resolve_config(agent=agent), mode="live", store=MemoryFixtureStore())["verdicts"][0]
    assert v["status"] == "pass", v
