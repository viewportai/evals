from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import httpx
import pytest
from viewportai.core import JudgeVerdict, emit

from fake_upstream import FakeUpstream
from viewportai.evals import MemoryFixtureStore, ViewportEvalsError, judge, lte, trace, trace_fixture
from viewportai.evals._dedupe import SOURCE_ATTRIBUTE, dedupe_events, dedupe_model_calls
from viewportai.evals._instrument import instrument, reset_instrumentation
from viewportai.evals._trace import slug
from viewportai.evals.testing import reply, script, tool_call


def run_agent() -> str:
    emit({"type": "agent", "id": "a1", "name": "support"})
    emit(
        {
            "type": "model_call",
            "parent_id": "a1",
            "model": "claude-opus-5-5",
            "usage": {"input_tokens": 800, "output_tokens": 100},
        }
    )
    emit({"type": "tool_call", "parent_id": "a1", "tool_name": "lookup_order", "args": {"order_id": "A-1001"}})
    emit(
        {
            "type": "tool_call",
            "parent_id": "a1",
            "tool_name": "issue_refund",
            "args": {"order_id": "A-1001", "amount": 142.5},
        }
    )
    emit({"type": "approval", "tool_name": "issue_refund", "decision": "ask", "status": "approved"})
    emit({"type": "skill_load", "skill": "refunds", "tokens": 10})
    return "Refund R-1001 issued."


def test_trace_queries_and_checks() -> None:
    with trace(fixture=False) as t:
        t.output = run_agent()
    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("lookup_order")
    assert t.called("issue_refund", order_id="A-1001")
    miss = t.called("issue_refund", amount=lte(100))
    assert not miss
    assert "args.amount: expected <= 100, got 142.5" in repr(miss)
    assert not t.called("delete_account")
    assert t.usage.tokens == 900 and t.usage.input_tokens == 800
    assert t.usage.cost_usd > 0
    assert "claude-opus-5-5" in t.prices
    assert len(t.calls("issue_refund")) == 1
    assert [a.tool_name for a in t.approvals] == ["issue_refund"]
    assert [s.skill for s in t.skills] == ["refunds"]
    assert [a.name for a in t.agents] == ["support"]
    assert len(t.model_calls) == 1 and len(t.events) == 6
    assert t.error is None and t.id is not None and t.latency_ms >= 0
    assert t.to_json()["output"] == "Refund R-1001 issued."
    assert t.to_trajectory().output == "Refund R-1001 issued."
    v = t.meets(
        {"tools": {"exactly": ["lookup_order", "issue_refund"]}, "approvals": {"status": {"issue_refund": "approved"}}}
    )
    assert v, repr(v)
    bad = t.meets({"model_calls": 2})
    assert not bad and "model_calls" in repr(bad)
    sub = t.within("support")
    assert sub.tool_names == ["lookup_order", "issue_refund"]
    assert "issue_refund" in repr(t)
    with pytest.raises(Exception, match="unknown key"):
        t.meets({"tool": ["x"]})


async def test_async_trace_errors_and_judges() -> None:
    async def slow_judge(_req: object) -> JudgeVerdict:
        await asyncio.sleep(0)
        return JudgeVerdict(passed=True, score=0.7)

    t = trace(fixture=False, judge=slow_judge)

    async def fail() -> None:
        async with t:
            emit({"type": "model_call", "model": "unknown-model"})
            raise RuntimeError("boom")

    with pytest.raises(RuntimeError):
        await fail()
    assert t.error is not None and t.error.type == "RuntimeError"
    with pytest.raises(ViewportEvalsError, match="unknown-model"):
        _ = t.usage.cost_usd
    async with trace(fixture=False, judge=slow_judge, allow_empty=True) as t2:
        t2.output = "Sorry, refund R-1 issued."
    expect = {"output": judge("apologizes")}
    with pytest.raises(ViewportEvalsError) as err:
        t2.meets(expect)
    assert err.value.code == "evals.judge_needs_async"
    check = await t2.ameets(expect)
    assert check and check.assertions[0]["score"] == 0.7


def test_nothing_captured_guard() -> None:
    with trace(fixture=False) as t:
        pass
    with pytest.raises(ViewportEvalsError) as err:
        t.called("x")
    assert err.value.code == "evals.nothing_captured"
    with trace(fixture=False, allow_empty=True, input="q") as t2:
        pass
    assert not t2.called("x")
    with pytest.raises(ViewportEvalsError), t2:
        pass


def test_script_fake_emits_model_calls() -> None:
    model = script(tool_call("lookup_order", order_id="A-1001"), reply("done"))
    with trace(fixture=False) as t:
        first = model.next()
        model.next()
    model.assert_consumed()
    assert first.calls[0].id == "call_1_1"
    assert [m.response_id for m in t.model_calls] == ["fake_1", "fake_2"]


def test_trace_fixture_records_and_replays(
    tmp_path: Path, upstream: FakeUpstream, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = MemoryFixtureStore()
    path = str(tmp_path / "f.fixture.json")

    def call() -> Any:
        emit({"type": "model_call", "model": "m"})
        with httpx.Client() as c:
            return c.post("https://api.anthropic.com/v1/messages", json={"q": 1}).json()

    from viewportai.evals._replay import transport

    transport.uninstall()  # so the replay patch installs on top of the redirect below
    # Point the provider host at the local fake upstream.
    real_send = httpx.HTTPTransport.handle_request

    def to_local(self: httpx.HTTPTransport, request: httpx.Request) -> httpx.Response:
        request.url = request.url.copy_with(scheme="http", host="127.0.0.1", port=upstream.port)
        return real_send(self, request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", to_local)
    with trace_fixture(path, "f"):
        with trace(mode="auto", store=store) as t1:
            t1.output = call()
        with trace(mode="auto", store=store):
            call()
    assert len(store.files[path]["runs"]) == 2
    assert len(upstream.requests) == 2
    with trace_fixture(path, "f"), trace(mode="replay", store=store) as t3:
        t3.output = call()
    assert len(upstream.requests) == 2
    assert t3.to_json()["output"] == t1.to_json()["output"]
    with trace_fixture(str(tmp_path / "missing.json"), "m"):
        with trace(mode="replay", store=store) as quiet:  # no provider request: a fixture is not needed
            quiet.output = "scripted"
        with pytest.raises(ViewportEvalsError) as err, trace(mode="replay", store=store):
            call()
    assert err.value.code == "evals.fixture_missing"
    transport.uninstall()


def test_dedupe_prefers_framework_events() -> None:
    fw = {"type": "model_call", "model": "m", "response_id": "r1", "usage": {"input_tokens": 1}}
    client = {
        "type": "model_call",
        "model": "m",
        "response_id": "r1",
        "usage": {"input_tokens": 1, "output_tokens": 2},
        "attributes": {SOURCE_ATTRIBUTE: "client"},
    }
    spans = {
        "type": "model_call",
        "model": "m",
        "usage": {"input_tokens": 1},
        "attributes": {SOURCE_ATTRIBUTE: "spans"},
    }
    out = dedupe_model_calls([client, fw, spans])
    assert len(out) == 1
    assert out[0]["usage"] == {"input_tokens": 1, "output_tokens": 2}
    assert "attributes" not in out[0]
    assert dedupe_model_calls([fw]) == [fw]


def test_instrument_and_slug() -> None:
    reset_instrumentation()
    assert instrument(False) == []
    assert instrument(["no_such_adapter"]) == []
    assert instrument("auto") == instrument(True)
    assert slug("Refunds a Damaged Order!") == "refunds-a-damaged-order"
    assert slug("Crème brûlée") == "creme-brulee"
    assert slug("???") == "test"


def test_approvals_are_human_decisions_and_gated_is_every_policy_outcome() -> None:
    from viewportai.evals import Trace

    t = Trace(
        trajectory={
            "events": [
                {"type": "model_call", "model": "m"},
                {"type": "approval", "tool_name": "read_file", "decision": "allow", "status": "allowed"},
                {
                    "type": "approval",
                    "tool_name": "send_sms",
                    "approval_id": "ap1",
                    "decision": "ask",
                    "status": "pending",
                },
                {
                    "type": "approval",
                    "tool_name": "send_sms",
                    "approval_id": "ap1",
                    "decision": "ask",
                    "status": "approved",
                },
                {"type": "approval", "tool_name": "delete_account", "decision": "deny"},
            ]
        }
    )
    assert [(a.tool_name, a.status) for a in t.approvals] == [("send_sms", "approved")]
    assert [a.tool_name for a in t.gated] == ["read_file", "send_sms", "send_sms", "delete_account"]
    assert t.meets({"approvals": ["send_sms"], "gated": {"decision": {"read_file": "allow"}}})


def test_an_explicit_sink_gets_events_and_the_trace_still_records_them() -> None:
    seen: list[Any] = []
    with trace(fixture=False, sink=seen.append) as t:
        emit({"type": "model_call", "model": "m"})
    assert len(seen) == 1
    assert len(t.model_calls) == 1


def test_every_scope_exits_when_one_exit_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    """A scope whose exit raises must not leave the scopes entered before it installed (the recorder's sink and the
    instrument scope here): later events would land in a finished trace."""
    from contextlib import contextmanager

    from viewportai.evals import _instrument, _trace  # pyright: ignore[reportPrivateUsage]

    real = _trace.with_sink
    seen: list[Any] = []

    @contextmanager
    def failing(sink: Any) -> Any:
        with real(sink):
            yield
        raise RuntimeError("sink exit failed")

    def patched(sink: Any) -> Any:
        return failing(sink) if sink == seen.append else real(sink)

    monkeypatch.setattr(_trace, "with_sink", patched)
    inside: list[object] = []
    t = trace(fixture=False, sink=seen.append)

    def body() -> None:
        with t:
            inside.append(_instrument._scope.get())  # pyright: ignore[reportPrivateUsage]
            emit({"type": "model_call", "model": "m"})

    with pytest.raises(RuntimeError, match="sink exit failed"):
        body()
    assert inside[0] is not None
    assert _instrument._scope.get() is None  # pyright: ignore[reportPrivateUsage]
    emit({"type": "model_call", "model": "after"})
    assert [e.model for e in t.model_calls] == ["m"]


def test_a_failed_enter_unwinds_the_scopes_entered_before_it(monkeypatch: pytest.MonkeyPatch) -> None:
    from viewportai.evals import _instrument, _trace  # pyright: ignore[reportPrivateUsage]

    def refuse(_sink: Any) -> Any:
        raise RuntimeError("sink refused")

    monkeypatch.setattr(_trace, "with_sink", refuse)
    with pytest.raises(RuntimeError, match="sink refused"), trace(fixture=False):
        pass
    assert _instrument._scope.get() is None  # pyright: ignore[reportPrivateUsage]


def test_trace_replay_options_add_hosts_and_redact(
    tmp_path: Path, upstream: FakeUpstream, monkeypatch: pytest.MonkeyPatch
) -> None:
    from viewportai.evals import ReplayOptions
    from viewportai.evals._replay import transport

    store = MemoryFixtureStore()
    path = str(tmp_path / "h.fixture.json")
    transport.uninstall()
    real_send = httpx.HTTPTransport.handle_request

    def to_local(self: httpx.HTTPTransport, request: httpx.Request) -> httpx.Response:
        request.url = request.url.copy_with(scheme="http", host="127.0.0.1", port=upstream.port)
        return real_send(self, request)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", to_local)

    def redact(exchange: Any) -> Any:
        exchange["request"]["body"] = {"q": "[redacted]"}
        return exchange

    options = ReplayOptions(hosts=["crm.example.com"], redact=redact)

    def call() -> Any:
        with httpx.Client() as c:
            return c.post("https://crm.example.com/v1/contacts", json={"q": "secret"}).json()

    with trace_fixture(path, "h"), trace(mode="record", store=store, allow_empty=True, replay=options):
        call()
    [exchange] = store.files[path]["runs"][0]["exchanges"]
    assert exchange["request"]["body"] == {"q": "[redacted]"}
    with trace_fixture(path, "h"), trace(mode="replay", store=store, allow_empty=True, replay=options):
        call()
    assert len(upstream.requests) == 1  # the extra host replayed from the fixture
    transport.uninstall()


def test_meets_runs_registered_and_trace_plugins_and_names_python_for_a_missing_one() -> None:
    from viewportai.evals import Outcome, assertion

    @assertion("test-trace/short-output")
    def short(t: Any, _options: object) -> Outcome:
        return Outcome(len(str(t.output).split()) < 10, "short")

    def has_refund(t: Any, _options: object) -> bool:
        return "R-" in str(t.output)

    with trace(fixture=False, assertions={"has-refund": has_refund}) as t:
        t.output = "Refund R-1001 issued"
        run_agent()
    r = t.meets({"use": ["test-trace/short-output", "has-refund"]})
    assert r.passed, r
    with pytest.raises(ViewportEvalsError) as err:
        t.meets({"use": ["nope"]})
    assert err.value.code == "evals.plugin_not_found"
    assert str(err.value.message) == (
        'no assertion plugin named "nope" is registered (Python: register it with @assertion("name"))'
    )


_FW = {SOURCE_ATTRIBUTE: "framework"}


def test_dedupe_tool_call_from_inside_a_framework_function_tool() -> None:
    out = dedupe_events(
        [
            {"type": "world_change", "world": "w", "changes": [], "parent_id": "core1", "tool_call_id": "core1"},
            {
                "type": "tool_call",
                "id": "core1",
                "tool_name": "x",
                "args": {"a": 1},
                "started_at": "2026-01-01T00:00:00.000Z",
            },
            {
                "type": "tool_call",
                "id": "oai1",
                "parent_id": "agent",
                "call_id": "c1",
                "tool_name": "x",
                "args": {"a": 1},
                "attributes": _FW,
            },
            {"type": "agent", "id": "agent", "name": "a", "attributes": _FW},
        ]
    )
    assert [e["type"] for e in out] == ["world_change", "tool_call", "agent"]
    assert out[1] == {
        "type": "tool_call",
        "id": "core1",
        "parent_id": "agent",
        "call_id": "c1",
        "tool_name": "x",
        "args": {"a": 1},
        "started_at": "2026-01-01T00:00:00.000Z",
    }
    assert out[0]["parent_id"] == "core1"


def test_dedupe_tool_calls_by_nesting_and_time_repoints_children() -> None:
    nested = dedupe_events(
        [
            {"type": "tool_call", "id": "f1", "tool_name": "x", "args": {"raw": "1"}, "attributes": _FW},
            {"type": "tool_call", "id": "m1", "parent_id": "f1", "tool_name": "x", "args": {"n": 1}},
            {"type": "world_change", "world": "w", "changes": [], "parent_id": "m1"},
        ]
    )
    assert len(nested) == 2
    assert nested[0]["id"] == "m1"
    assert "parent_id" not in nested[0]
    timed = dedupe_events(
        [
            {
                "type": "tool_call",
                "id": "m1",
                "tool_name": "x",
                "args": {"n": 1},
                "started_at": "2026-01-01T00:00:00.002Z",
                "latency_ms": 3,
            },
            {
                "type": "tool_call",
                "id": "f1",
                "tool_name": "x",
                "args": {"raw": "1"},
                "started_at": "2026-01-01T00:00:00.001Z",
                "latency_ms": 5,
                "attributes": _FW,
            },
            {"type": "note", "parent_id": "f1"},
        ]
    )
    assert [e.get("id", e.get("parent_id")) for e in timed] == ["m1", "m1"]


def test_dedupe_tool_calls_keeps_distinct_calls() -> None:
    events: list[dict[str, Any]] = [
        {"type": "tool_call", "id": "m1", "tool_name": "inner", "args": {}},
        {"type": "tool_call", "id": "f1", "tool_name": "outer", "args": {}, "attributes": _FW},
        {"type": "tool_call", "id": "m2", "call_id": "a", "tool_name": "x", "args": {}},
        {"type": "tool_call", "id": "f2", "call_id": "b", "tool_name": "x", "args": {}, "attributes": _FW},
        {"type": "tool_call", "id": "m3", "tool_name": "y", "args": {}},
        {"type": "tool_call", "id": "m4", "tool_name": "y", "args": {}},
    ]
    assert len(dedupe_events(events)) == 6
    paired = dedupe_events(
        [
            {"type": "tool_call", "id": "m1", "tool_name": "x", "args": {"a": 1}},
            {"type": "tool_call", "id": "f1", "tool_name": "x", "args": {"a": 1}, "attributes": _FW},
            {"type": "tool_call", "id": "m2", "tool_name": "x", "args": {"a": 1}},
            {"type": "tool_call", "id": "f2", "tool_name": "x", "args": {"a": 1}, "attributes": _FW},
            {"type": "tool_call", "id": "f3", "tool_name": "x", "args": {"a": 2}, "attributes": _FW},
        ]
    )
    assert [e["id"] for e in paired] == ["m1", "m2", "f3"]
