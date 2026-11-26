from __future__ import annotations

import asyncio
import contextlib
from typing import Annotated, Any

import pytest
from pydantic import Field
from viewportai.core import Event, ToolContext, ViewportError, with_sink

from viewportai.evals import ViewportEvalsError, WorldError, world
from viewportai.evals._case.load import parse_case_file
from viewportai.evals._case.validate import case_file_issues, expect_issues
from viewportai.evals._expect.evaluate import EvalContext, aevaluate
from viewportai.evals._world import apply_changes, diff_state, format_world_path, parse_world_path
from viewportai.evals._world._diff import json_issue, merge_seed
from viewportai.evals._world._paths import WILDCARD, is_under, overlaps, segment_key
from viewportai.evals.worlds import PACKS, PAYMENTS_INVARIANTS, crm, payments


def _noop(state: dict[str, Any]) -> None:
    return None


def _nothing() -> None:
    return None


def _varargs(state: dict[str, Any], *xs: object) -> None:
    return None


def make_shop() -> Any:
    shop = world("shop", state={"orders": {"A-1001": {"status": "delivered", "total": 42.5}}, "refunds": {}})

    @shop.tool
    def issue_refund(
        state: dict[str, Any], order_id: str, amount: Annotated[float, Field(description="USD")]
    ) -> dict[str, Any]:
        """Refund an order."""
        order = state["orders"].get(order_id)
        if order is None:
            raise WorldError("not_found", f"no order {order_id}")
        if amount > order["total"]:
            order["status"] = "half-written"  # mutated before failing: must roll back
            raise WorldError("invalid_amount", f"refund {amount} is more than {order['total']}")
        rid = f"R-{order_id[2:]}"
        state["refunds"][rid] = {"order_id": order_id, "amount": amount}
        order["status"] = "refunded"
        return {"refund_id": rid, "order": order}

    @shop.tool(name="crash", description="Always breaks.")
    def crash(state: dict[str, Any]) -> None:
        state["refunds"]["x"] = {}
        raise TypeError("boom")

    @shop.tool
    def leak(state: dict[str, Any]) -> None:
        state["when"] = object()

    @shop.tool
    def look(state: dict[str, Any]) -> Any:
        return state["orders"]

    @shop.tool
    async def slow_append(state: dict[str, Any], item: str, ms: int = 0) -> int:
        log = state.get("log", [])
        await asyncio.sleep(ms / 1000)
        state["log"] = [*log, item]
        return len(state["log"])

    @shop.tool
    def with_context(state: dict[str, Any], ctx: ToolContext) -> str | None:
        return ctx.call_id

    return shop


async def capture(coro: Any) -> tuple[Any, list[dict[str, Any]]]:
    events: list[dict[str, Any]] = []

    def sink(e: Event) -> None:
        events.append(e.model_dump(mode="json", exclude_none=True))

    with with_sink(sink):
        value = await coro
    return value, events


# ---------------------------------------------------------------- definitions


def test_definitions_validate_names_state_and_tools() -> None:
    with pytest.raises(ViewportEvalsError, match="must be letters"):
        world("1bad", state={})
    with pytest.raises(ViewportEvalsError, match="JSON object"):
        world("ok", state=[])  # type: ignore[arg-type]
    with pytest.raises(ViewportEvalsError, match=r"NaN at \$\.n"):
        world("ok", state={"n": float("nan")})
    with pytest.raises(ViewportEvalsError, match=r"a int key at \$"):
        world("ok", state={1: "x"})  # type: ignore[dict-item]
    shop = make_shop()
    with pytest.raises(ViewportEvalsError, match="already has a tool"):
        shop.tool(name="look")(_noop)
    with pytest.raises(ViewportEvalsError, match="non-empty name"):
        shop.tool(name="")(_noop)
    with pytest.raises(ViewportEvalsError, match="state as its first argument"):
        shop.tool(name="nothing")(_nothing)
    with pytest.raises(TypeError, match=r"\*args"):
        shop.tool(name="varargs")(_varargs)
    with pytest.raises(ViewportEvalsError, match="instance name"):
        shop.create(name="no spaces")
    assert repr(shop) == (
        "World(name='shop', tools=['issue_refund', 'crash', 'leak', 'look', 'slow_append', 'with_context'])"
    )


def test_packs_are_frozen_and_extend_into_editable_copies() -> None:
    with pytest.raises(ViewportEvalsError, match=r'crm.extend\("my_crm"\)'):
        crm.tool(name="x")(_noop)
    mine = crm.extend("my_crm", invariants=[{"name": "x", "never": {"tool": "noop"}}])

    @mine.tool
    def noop(state: dict[str, Any]) -> None:
        """Nothing."""

    assert mine.name == "my_crm"
    assert mine.tool_names[-1] == "noop"
    assert "noop" not in crm.tool_names
    assert len(mine.invariants) == 1
    assert crm.extend().name == "crm"
    assert set(PACKS) == {"calendar", "crm", "inbox", "payments"}
    assert payments.invariants == tuple(PAYMENTS_INVARIANTS)


def test_seed_deep_merges_and_state_is_a_copy() -> None:
    shop = make_shop()
    w = shop.create({"orders": {"A-2": {"status": "new", "total": 1}}, "log": ["a"]})
    assert sorted(w.state["orders"]) == ["A-1001", "A-2"]
    assert w.state["log"] == ["a"]
    assert w.changed == []
    copy = shop.state
    copy["orders"].clear()
    assert shop.state["orders"]
    with pytest.raises(ViewportEvalsError, match="Infinity"):
        shop.create({"x": float("inf")})
    with pytest.raises(ViewportEvalsError, match="seed must be a JSON object"):
        shop.initial_state([])  # type: ignore[arg-type]
    assert repr(w) == "WorldInstance(name='shop', world='shop')"


# ---------------------------------------------------------------- instances


async def test_a_call_emits_one_world_change_under_its_tool_call() -> None:
    w = make_shop().create()
    value, events = await capture(w.tool("issue_refund").execute({"order_id": "A-1001", "amount": 10}))
    assert value == {"refund_id": "R-1001", "order": {"status": "refunded", "total": 42.5}}
    call = next(e for e in events if e["type"] == "tool_call")
    change = next(e for e in events if e["type"] == "world_change")
    assert change["world"] == "shop"
    assert change["tool_call_id"] == call["id"] == change["parent_id"]
    assert change["changes"] == [
        {"op": "replace", "path": "$.orders['A-1001'].status", "before": "delivered", "after": "refunded"},
        {"op": "add", "path": "$.refunds['R-1001']", "after": {"order_id": "A-1001", "amount": 10}},
    ]
    assert w.changed == ["$.orders['A-1001'].status", "$.refunds['R-1001']"]
    assert w.history == [{"tool": "issue_refund", "tool_call_id": call["id"], "changes": change["changes"]}]
    assert w.initial["refunds"] == {}
    assert w.tools[0].description == "Refund an order."
    assert w.tools[0].input_schema["properties"]["amount"]["description"] == "USD"


async def test_results_are_copies() -> None:
    w = make_shop().create()
    orders = await w.tool("look").execute({})
    orders["A-1001"]["status"] = "hacked"
    assert w.state["orders"]["A-1001"]["status"] == "delivered"


async def test_the_commit_is_a_copy_so_a_kept_draft_cannot_edit_the_state() -> None:
    counter = world("counter", state={"n": 0})
    kept: list[dict[str, Any]] = []

    @counter.tool
    def bump(state: dict[str, Any]) -> None:
        """Add one."""
        state["n"] += 1
        kept.append(state)

    w = counter.create()
    await w.tool("bump").execute({})
    kept[0]["n"] = 99
    assert w.state["n"] == 1
    assert w.changed == ["$.n"]


async def test_world_error_rolls_back_and_reaches_the_model() -> None:
    w = make_shop().create()
    with with_sink(lambda e: None), pytest.raises(WorldError) as err:
        await w.tool("issue_refund").execute({"order_id": "A-1001", "amount": 99})
    assert err.value.code == "invalid_amount"
    assert isinstance(err.value, ViewportError)
    _, events = await capture(_swallow(w.tool("issue_refund").execute({"order_id": "nope", "amount": 1})))
    assert [e["type"] for e in events] == ["tool_call"]
    assert events[0]["error"] == {"type": "not_found", "message": "no order nope"}
    assert w.state["orders"]["A-1001"]["status"] == "delivered"
    assert w.faults == []


async def _swallow(coro: Any) -> None:
    with contextlib.suppress(Exception):  # the test reads the recorded events instead
        await coro


async def test_other_exceptions_are_faults_and_end_state_reads_raise() -> None:
    w = make_shop().create()
    _, events = await capture(_swallow(w.tool("crash").execute({})))
    fault = next(e for e in events if e["type"] == "world_fault")
    assert fault["tool_name"] == "crash"
    assert fault["error"] == {"type": "TypeError", "message": "boom"}
    assert w.faults == [
        {"tool": "crash", "tool_call_id": fault["tool_call_id"], "error": {"type": "TypeError", "message": "boom"}}
    ]
    assert w.initial["refunds"] == {}
    with pytest.raises(ViewportEvalsError, match="crash raised TypeError: boom; the call was rolled back"):
        _ = w.state
    with pytest.raises(ViewportEvalsError):
        _ = w.changed


async def test_state_that_stops_being_json_is_a_fault() -> None:
    w = make_shop().create()
    with pytest.raises(ViewportEvalsError, match=r"leak left a object at \$\.when"):
        await w.tool("leak").execute({})
    assert w.faults[0]["error"]["type"] == "evals.world_invalid"


async def test_calls_on_one_instance_run_one_at_a_time() -> None:
    w = make_shop().create()
    tool = w.tool("slow_append")
    runs = [tool.execute({"item": "a", "ms": 20}), tool.execute({"item": "b"}), tool.execute({"item": "c", "ms": 5})]
    results: list[object] = list(await asyncio.gather(*runs))
    assert results == [1, 2, 3]
    assert w.state["log"] == ["a", "b", "c"]
    assert [[c["path"] for c in h["changes"]] for h in w.history] == [["$.log"], ["$.log[1]"], ["$.log[2]"]]


async def test_instances_are_isolated_named_and_looked_up() -> None:
    shop = make_shop()
    a = shop.create()
    b = shop.create(name="backup")
    _, events = await capture(b.tool("issue_refund").execute({"order_id": "A-1001", "amount": 1}))
    assert a.changed == []
    assert len(b.changed) == 2
    assert next(e for e in events if e["type"] == "world_change")["world"] == "backup"
    with pytest.raises(ViewportEvalsError, match='Did you mean "issue_refund"'):
        a.tool("issue_refnd")
    with pytest.raises(ViewportEvalsError, match=r'has no tool "zzzzzzzz"$'):
        a.tool("zzzzzzzz")


async def test_without_a_sink_nothing_is_emitted_and_context_flows() -> None:
    w = make_shop().create()
    await w.tool("issue_refund").execute({"order_id": "A-1001", "amount": 1})
    assert "tool_call_id" not in w.history[0]
    assert await w.tool("with_context").execute({}, ToolContext(call_id="c1")) == "c1"
    with pytest.raises(ViewportError, match=r"arguments is invalid"):
        await w.tool("issue_refund").execute({"order_id": 1})


async def test_json_schema_tools_take_args_and_optionally_context() -> None:
    counter = world("counter", state={"n": 0})
    schema = {"type": "object", "properties": {"by": {"type": "integer", "minimum": 1}}, "required": ["by"]}

    @counter.tool(input_schema=schema)
    def add(state: dict[str, Any], args: dict[str, Any]) -> int:
        state["n"] += args["by"]
        return int(state["n"])

    @counter.tool(name="who", input_schema={"type": "object"})
    def who(state: dict[str, Any], args: dict[str, Any], context: ToolContext) -> str | None:
        return context.call_id

    w = counter.create()
    assert await w.tool("add").execute({"by": 2}) == 2
    assert await w.tool("who").execute({}, ToolContext(call_id="k")) == "k"
    with pytest.raises(ViewportError) as err:
        await w.tool("add").execute({"by": 0})
    assert err.value.code == "core.tool_args_invalid"


# ---------------------------------------------------------------- diff and paths


def test_diff_orders_structurally_and_replays() -> None:
    before = {"b": 1, "a": {"x": [1, 2, 3]}, "gone": True, "list": [1]}
    after = {"b": 2, "a": {"x": [1, 9]}, "added": None, "list": [1, {"y": 1}]}
    changes = diff_state(before, after)
    assert [(c["op"], c["path"]) for c in changes] == [
        ("replace", "$.a.x[1]"),
        ("remove", "$.a.x[2]"),
        ("add", "$.added"),
        ("replace", "$.b"),
        ("remove", "$.gone"),
        ("add", "$.list[1]"),
    ]
    assert apply_changes(before, changes) == (True, after)
    assert diff_state({"n": 1}, {"n": 1.0}) == []
    assert apply_changes({}, [{"op": "replace", "path": "$.missing.x", "after": 1}]) == (False, "$.missing.x")
    assert apply_changes({"a": 1}, [{"op": "add", "path": "$.a", "after": 1}]) == (False, "$.a")
    assert apply_changes({}, [{"op": "remove", "path": "$.a"}]) == (False, "$.a")
    assert apply_changes({"a": []}, [{"op": "add", "path": "$.a[3]"}]) == (False, "$.a[3]")
    assert apply_changes({"a": [1]}, [{"op": "add", "path": "$.a[0]"}]) == (False, "$.a[0]")
    assert apply_changes({"a": 1}, [{"op": "add", "path": "$.a[0]"}]) == (False, "$.a[0]")
    assert apply_changes({}, [{"op": "add", "path": "nope"}]) == (False, "nope")
    assert apply_changes({}, [{"op": "add"}]) == (False, "(missing)")


def test_json_checks_copies_and_merges() -> None:
    assert json_issue({"a": [1, {"b": (1,)}]}) == ("$.a[1].b", "a tuple")
    assert json_issue({"big": 2**60}) == ("$.big", "an integer beyond 2^53")
    assert json_issue({"f": float("-inf")}) == ("$.f", "-Infinity")
    assert merge_seed({"a": {"b": 1, "c": [1]}}, {"a": {"c": [2]}}) == {"a": {"b": 1, "c": [2]}}
    assert merge_seed({"a": 1}, [1]) == [1]


def test_paths_format_parse_sort_and_match() -> None:
    assert format_world_path([]) == "$"
    assert format_world_path(["refunds", "R-1001", 0, WILDCARD, "it's", "a\\b", "\n\x01"]) == (
        "$.refunds['R-1001'][0].*['it\\'s']['a\\\\b']['\\n\\u0001']"
    )
    assert parse_world_path(format_world_path(["it's", "x y", 3]), concrete=True) == ["it's", "x y", 3]
    assert parse_world_path("$.a.*", concrete=True) == "wildcards are not allowed here; list concrete paths"
    assert parse_world_path("$.a[-1]", concrete=False) == "negative indexes are not allowed here"
    assert repr(WILDCARD) == "WILDCARD"
    assert segment_key(["a", 2]) < segment_key(["a", 10])
    assert segment_key([1]) < segment_key(["a"])
    assert is_under(["a", "b", "c"], ["a", WILDCARD])
    assert not is_under(["a"], ["a", "b"])
    assert overlaps(["a"], ["a", "b"])
    assert not overlaps(["a", "c"], ["a", "b"])


# ---------------------------------------------------------------- validation and evaluation


def test_case_validation_for_worlds() -> None:
    def codes(doc: object) -> list[tuple[str, str, str | None]]:
        return [(i.path, i.code, i.suggestion) for i in case_file_issues(doc)]

    assert codes({"input": "x", "world": {"crm": {}}, "expect": {"world": {"cmr": {"changed": []}}}}) == [
        ("expect.world.cmr", "world_undeclared", "crm")
    ]
    assert codes({"input": "x", "world": {"crm": {}}, "expect": {"world": {"crm": {"changed": ["refunds"]}}}}) == [
        ("expect.world.crm.changed[0]", "path_invalid", "$.refunds")
    ]
    assert codes({"input": "x", "world": {"crm": {"seeds": {}}}}) == [("world.crm.seeds", "unknown_key", "seed")]
    assert codes({"input": "x", "world": {"1x": {}}}) == [('world["1x"]', "pattern", None)]
    suite: dict[str, Any] = {
        "defaults": {"world": {"crm": {}}, "expect": {"world": {"inbox": {}}}},
        "cases": [{"id": "a", "input": "x", "world": {"inbox": {}}, "expect": {"world": {"crm": {}, "inbox": {}}}}],
    }
    assert codes(suite) == [("defaults.expect.world.inbox", "world_undeclared", None)]
    assert [i.code for i in expect_issues({"agents": {"within": {"a": {"world": {}}}}})] == ["unknown_key"]


def test_suite_defaults_merge_worlds() -> None:
    text = """
defaults:
  world: { crm: { seed: { contacts: {} } }, inbox: {} }
  expect: { world: { crm: { not_changed: [$.deals], changed: [] } } }
cases:
  - id: a
    input: x
    world: { crm: { use: crm } }
    expect: { world: { crm: { not_changed: [$.contacts], only_changed: [$.notes] } } }
"""
    [loaded] = parse_case_file(text, "suite.yaml")
    c = loaded.case
    assert c["world"] == {"crm": {"use": "crm"}, "inbox": {}}
    assert c["expect"]["world"]["crm"] == {
        "not_changed": ["$.deals", "$.contacts"],
        "changed": [],
        "only_changed": ["$.notes"],
    }


async def test_evaluation_rebuilds_the_end_state_from_events() -> None:
    initial: dict[str, Any] = {"orders": {"A-1": {"status": "new"}}, "log": []}
    t = {
        "events": [
            {"type": "world_change", "world": "shop", "changes": [{"op": "add", "path": "$.log[0]", "after": "x"}]},
            {"type": "world_change", "world": "other", "changes": [{"op": "add", "path": "$.zzz", "after": 1}]},
        ]
    }
    expect = {"world": {"shop": {"state": {"log": ["x"]}, "changed": ["$.log[0]"], "not_changed": ["$.orders"]}}}
    rs = await aevaluate(expect, t, EvalContext(worlds={"shop": initial}))
    assert [(r["name"], r["passed"]) for r in rs] == [
        ("world.shop.state", True),
        ("world.shop.changed", True),
        ("world.shop.not_changed", True),
    ]
    within: dict[str, Any] = {"agents": {"within": {"a": {"tools": []}}}}
    t2 = {"events": [{"type": "agent", "id": "x", "name": "a"}]}
    rs = await aevaluate(within, t2, EvalContext(worlds={"shop": initial}))
    assert [r["name"] for r in rs] == ["agents.within.a.tools.called"]  # no world results inside within
