from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel
from viewportai.core import JudgeRequest, JudgeVerdict, Trajectory, with_sink

import viewportai.evals as ev
from viewportai.evals import ConfigError, Outcome, assertion, evaluate, fake_judge, llm_judge
from viewportai.evals._config import (
    _AGENTS,  # pyright: ignore[reportPrivateUsage]
    config_from_env,
    import_object,
    load_config,
    resolve_agent,
    wants_prompt,
)
from viewportai.evals._expect.plugins import registered_assertions
from viewportai.evals._fixture import FileFixtureStore, fixture_path_for, parse_fixture, staleness
from viewportai.evals.judges import judge_prompt, parse_judge_answer
from viewportai.evals.testing import fake_tool, reply, script, tool_call, tool_error, turn, when


def echo(prompt: str) -> str:
    return prompt


def req(rubric: str = "r", value: object = "v", threshold: float | None = None) -> JudgeRequest:
    return JudgeRequest(rubric=rubric, judge="default", value=value, path="", threshold=threshold)


def test_matcher_helpers_are_plain_data() -> None:
    assert ev.lte(100) == {"lte": 100}
    assert ev.regex("^R-", "i") == {"regex": {"pattern": "^R-", "flags": "i"}}
    assert ev.regex("x") == {"regex": "x"}
    assert ev.any_of(1, 2) == {"any_of": [1, 2]}
    assert ev.not_(ev.contains("x")) == {"not": {"contains": "x"}}
    assert ev.jsonpath("$.a", 1) == {"jsonpath": {"$.a": 1}}
    assert ev.judge("polite", threshold=0.7, judge="strict", style="x") == {
        "judge": {"rubric": "polite", "threshold": 0.7, "judge": "strict", "options": {"style": "x"}}
    }
    helpers: list[dict[str, Any]] = [
        ev.equals(1),
        ev.lt(1),
        ev.gt(1),
        ev.gte(1),
        ev.not_contains("x"),
        ev.icontains("x"),
        ev.starts_with("x"),
        ev.ends_with("x"),
        ev.len_(2),
        ev.is_("integer"),
        ev.exists(),
        ev.json_schema({}),
        ev.all_of(1),
        ev.fields(type="refund"),
    ]
    assert all(isinstance(h, dict) and len(h) == 1 for h in helpers)


def test_script_semantics() -> None:
    s = script(
        turn(tool_call("a", x=1), tool_call("b", id="given")),
        when(lambda r: r.model == "never", reply("skipped")),
        tool_error("c"),
        reply("done", usage={"output_tokens": 7, "cache_read_tokens": 3}),
        model="m",
    )
    with with_sink(lambda _e: None):
        t1 = s.next()
        t2 = s.next()
        t3 = s.next()
    assert [c.id for c in t1.calls] == ["call_1_1", "given"]
    assert t1.finish_reason == "tool_calls" and t1.usage["input_tokens"] == 100
    assert t2.calls[0].raw == "{"
    assert t2.usage["input_tokens"] == 100 + t1.usage["output_tokens"]
    assert t3.usage == {
        "input_tokens": 100 + t1.usage["output_tokens"] + t2.usage["output_tokens"],
        "output_tokens": 7,
        "cache_read_tokens": 3,
    }
    assert t3.finish_reason == "stop"
    with pytest.raises(ev.ViewportEvalsError, match="request #4"):
        s.next()
    s2 = script(reply("x"))
    with pytest.raises(ev.ViewportEvalsError, match="1 unconsumed"):
        s2.assert_consumed()


async def test_fake_tool_and_judges() -> None:
    t = fake_tool("issue_refund", returns={"refund_id": "R-1"})
    assert await t.execute({"order_id": "A"}) == {"refund_id": "R-1"}
    assert len(t.calls) == 1
    boom = fake_tool("x", raises="nope")
    with pytest.raises(RuntimeError, match="nope"):
        await boom.execute({})
    h = fake_tool("h", handler=lambda a: a["n"] * 2)
    assert await h.execute({"n": 2}) == 4

    j = fake_judge([{"passed": True, "score": 0.5}])
    assert (await j(req())).score == 0.5
    with pytest.raises(ev.ViewportEvalsError, match="no verdict left"):
        await j(req())
    assert (await fake_judge()(req())).passed
    assert (await fake_judge(lambda r: JudgeVerdict(passed=r.rubric == "r"))(req())).passed

    async def complete(prompt: str, _r: JudgeRequest) -> str:
        assert "<rubric>" in prompt
        return 'Sure: ```json\n{"score": 0.9, "reason": "fine"}\n```'

    v = await llm_judge(complete=complete)(req(threshold=0.95))
    assert (v.passed, v.score, v.reason) == (False, 0.9, "fine")
    assert parse_judge_answer('{"passed": true}').passed
    assert parse_judge_answer('{"score": 2}').score == 1.0
    with pytest.raises(ev.ViewportEvalsError, match="did not answer"):
        parse_judge_answer("no json [here]")
    assert '"a": 1' in judge_prompt(req(value={"a": 1}))


class MaxWords(BaseModel):
    max: int


def test_assertion_plugins_with_options() -> None:
    @assertion("max-words-test")
    def max_words(t: Trajectory, options: MaxWords) -> Outcome:
        n = len(str(t.output).split())
        return Outcome(n <= options.max, f"{n} words")

    @assertion("async-ok-test")
    async def ok(_t: Trajectory, _o: object) -> bool:
        return True

    plugins = registered_assertions()
    ctx = ev.EvalContext(plugins=plugins)
    traj: dict[str, Any] = {"events": [], "output": "one two three"}
    r = evaluate({"use": [{"max-words-test": {"max": 2}}, "async-ok-test"]}, traj, ctx)
    assert [(a["passed"], a["message"]) for a in r] == [(False, "3 words"), (True, "passed")]
    with pytest.raises(ev.ViewportEvalsError) as err:
        evaluate({"use": ["missing"]}, traj, ctx)
    assert err.value.code == "evals.plugin_not_found"
    bad = evaluate({"use": [{"max-words-test": {"max": "x"}}]}, traj, ctx)
    assert "invalid options" in bad[0]["message"]


def test_config_env_pyproject_and_agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env = {
        "VIEWPORT_EVALS_MODE": "replay",
        "VIEWPORT_EVALS_CONCURRENCY": "8",
        "VIEWPORT_EVALS_CASES": "a.yaml, b.yaml",
        "VIEWPORT_EVALS_FIXTURES_DIR": "fx",
        "VIEWPORT_EVALS_INSTRUMENT": "langgraph",
    }
    assert config_from_env(env) == {
        "mode": "replay",
        "concurrency": 8,
        "cases": ["a.yaml", "b.yaml"],
        "fixtures_dir": "fx",
        "instrument": ["langgraph"],
    }
    assert config_from_env({"VIEWPORT_EVALS_INSTRUMENT": "false"})["instrument"] is False
    for k, v in (("MODE", "x"), ("CONCURRENCY", "0")):
        with pytest.raises(ConfigError):
            config_from_env({f"VIEWPORT_EVALS_{k}": v})

    (tmp_path / "agentmod.py").write_text("def run(prompt: str) -> str:\n    return prompt\n")
    monkeypatch.syspath_prepend(str(tmp_path))  # pyright: ignore[reportUnknownMemberType]
    (tmp_path / "pyproject.toml").write_text(
        '[tool.viewport.evals]\nagent = "agentmod:run"\nfixtures_dir = "fx"\nconcurrency = 2\n'
    )
    cfg = load_config(cwd=str(tmp_path), env={})
    assert cfg.default_agent is not None and wants_prompt(cfg.default_agent)
    assert cfg.fixtures_dir == os.path.join(str(tmp_path), "fx") and cfg.concurrency == 2
    assert resolve_agent(None, cfg)[0] == "default"
    (tmp_path / "pyproject.toml").write_text("[tool.viewport.evals]\nagnet = 1\n")
    with pytest.raises(ConfigError, match='Did you mean "agent"'):
        load_config(cwd=str(tmp_path), env={})
    with pytest.raises(ConfigError):
        import_object("nocolon")
    with pytest.raises(ConfigError):
        import_object("no_such_module_xyz:x")
    with pytest.raises(ConfigError):
        import_object("agentmod:nope")

    cfg2 = ev.resolve_config(agents={"a": echo, "b": echo})
    with pytest.raises(ConfigError, match="several are registered"):
        resolve_agent(None, cfg2)
    with pytest.raises(ConfigError, match='Did you mean "support"'):
        resolve_agent("supprt", ev.resolve_config(agents={"support": echo, "ab": echo}))
    with pytest.raises(ConfigError, match="no agent is registered"):
        resolve_agent(None, ev.resolve_config())


def test_agent_decorator_registers() -> None:
    try:

        @ev.agent
        def default(prompt: str) -> str:
            return prompt

        @ev.agent("named")
        def named(prompt: str) -> str:
            return prompt

        cfg = ev.resolve_config()
        assert cfg.default_agent is default and cfg.agents["named"] is named
    finally:
        _AGENTS.clear()


def test_fixture_files(tmp_path: Path) -> None:
    store = FileFixtureStore()
    path = str(tmp_path / "a" / "x.fixture.json")
    assert store.read(path) is None
    store.write(path, {"id": "x", "runs": [{"trajectory": {"events": []}}], "z": 1e-7})
    assert Path(path).read_text().endswith("}\n")
    assert store.read(path) == {"id": "x", "runs": [{"trajectory": {"events": []}}], "z": 1e-7}
    for bad in ("{", "[]", '{"id": "x", "runs": [{}]}'):
        with pytest.raises(ev.FixtureError):
            parse_fixture(bad, "p")
    # Fixture paths are store keys and printed in messages: POSIX on every OS.
    assert (
        fixture_path_for({"id": "x", "fixture": "f.json"}, str(tmp_path / "c.yaml")) == (tmp_path / "f.json").as_posix()
    )
    assert fixture_path_for({"id": "x"}, "c.yaml", os.path.join("fx", "deep")) == "fx/deep/x.fixture.json"
    assert staleness({"input": "x", "runs": 3}, {"runs": [1]}) == "1 recorded run, case asks for 3"
    assert staleness({"input": "x"}, {"case_hash": "sha256:0", "runs": [1]}) == "the case input, agent or runs changed"
