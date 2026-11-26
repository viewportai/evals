from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from fake_upstream import FakeUpstream
from viewportai.evals._fake_secrets import expand_fakes
from viewportai.evals._replay import (
    DEFAULT_IGNORE,
    ReplayMissError,
    ReplaySession,
    ReplayUnusedError,
    current_session,
    match_key,
    replay_scope,
    stable_json,
    start_replay_proxy,
)
from viewportai.evals._replay.normalize import mask_secrets, normalize_request
from viewportai.evals._replay.sse import format_sse_event, parse_sse

VECTORS = expand_fakes(json.loads((Path(__file__).parent / "replay" / "key-vectors.json").read_text()))


def test_stable_json_vectors() -> None:
    for v in VECTORS["stable_json"]:
        from viewportai.evals._replay.normalize import parse_json

        ok, value = parse_json(v["json"])
        assert ok
        assert stable_json(value) == v["stable"]


def test_key_vectors() -> None:
    for v in VECTORS["keys"]:
        ignore = [*DEFAULT_IGNORE, *v["ignore"]]
        req = normalize_request(
            v["method"], httpx.URL(v["url"]), None if v["body"] is None else v["body"].encode(), ignore
        )
        canonical = {"body": req.body, "host": req.host, "method": req.method, "path": req.path}
        assert stable_json(canonical) == v["normalized"], v["name"]
        assert match_key(method=req.method, host=req.host, path=req.path, body=req.body) == v["key"], v["name"]


def _post(client: httpx.Client, url: str, body: dict[str, object]) -> httpx.Response:
    return client.post(url, json=body, headers={"authorization": "Bearer sk-abcdefghijklmnopqrstu"})


def test_record_then_replay_offline(upstream: FakeUpstream) -> None:
    rec = ReplaySession(mode="record", hosts=[upstream.host])
    with replay_scope(rec), httpx.Client() as c:
        assert current_session() is rec
        r = _post(c, f"{upstream.url}/v1/messages", {"messages": ["hi"], "user": "u1"})
        assert r.json()["echo"] == ["hi"]
    assert rec.recorded_count == 1
    ex = rec.exchanges
    assert ex[0]["host"] == "127.0.0.1"
    assert "authorization" not in json.dumps(ex)
    upstream.close()

    rep = ReplaySession(mode="replay", exchanges=ex, hosts=[upstream.host])
    with replay_scope(rep), httpx.Client() as c:
        r = _post(c, f"{upstream.url}/v1/messages", {"messages": ["hi"], "user": "someone else"})
        assert r.json()["echo"] == ["hi"]
    rep.assert_consumed()
    assert rep.recorded_count == 0


def test_replay_miss_has_a_diff(upstream: FakeUpstream) -> None:
    rec = ReplaySession(mode="record", hosts=[upstream.host])
    with replay_scope(rec), httpx.Client() as c:
        _post(c, f"{upstream.url}/v1/messages", {"messages": ["hi"]})
    rep = ReplaySession(mode="replay", exchanges=rec.exchanges, hosts=[upstream.host])
    with replay_scope(rep), httpx.Client() as c, pytest.raises(ReplayMissError) as err:
        _post(c, f"{upstream.url}/v1/messages", {"messages": ["bye"]})
    assert "messages[0]" in str(err.value)
    assert rep.misses
    unused = ReplaySession(mode="replay", exchanges=rec.exchanges, hosts=[upstream.host])
    with pytest.raises(ReplayUnusedError):
        unused.assert_consumed()


async def test_async_client_and_sse(upstream: FakeUpstream) -> None:
    rec = ReplaySession(mode="auto", hosts=[upstream.host])
    async with replay_scope(rec), httpx.AsyncClient() as c:
        r = await c.post(f"{upstream.url}/v1/messages", json={"stream": True})
        text = r.text
    assert parse_sse(text)[2] == {"event": "delta", "data": '{"i": 2}'}
    assert rec.exchanges[0]["response"].get("events", [{}])[0].get("event") == "delta"
    rep = ReplaySession(mode="replay", exchanges=rec.exchanges, hosts=[upstream.host])
    async with replay_scope(rep), httpx.AsyncClient() as c:
        r = await c.post(f"{upstream.url}/v1/messages", json={"stream": True})
        assert parse_sse(r.text) == parse_sse(text)
    assert len(upstream.requests) == 1


def test_non_provider_hosts_pass_through_outside_strict_replay(upstream: FakeUpstream) -> None:
    for mode in ("record", "auto", "passthrough"):
        s = ReplaySession(mode=mode)  # type: ignore[arg-type]
        with replay_scope(s), httpx.Client() as c:
            assert c.post(f"{upstream.url}/x", json={}).status_code == 200
        assert s.exchanges == []
        assert s.blocked == []


def test_allow_hosts_pass_through_strict_replay(upstream: FakeUpstream) -> None:
    s = ReplaySession(mode="replay", allow_hosts=["localhost"])
    with replay_scope(s), httpx.Client() as c:
        assert c.post(f"{upstream.url}/x", json={}).status_code == 200
    assert s.blocked == []


def test_proxy_serves_child_processes(upstream: FakeUpstream) -> None:
    rec = ReplaySession(mode="record", hosts=[upstream.host])
    with start_replay_proxy(rec, upstream=upstream.url, upstream_scheme="http") as proxy:
        assert proxy.url.startswith("http://127.0.0.1:")
        assert "ANTHROPIC_BASE_URL" in proxy.env
        r = httpx.post(f"{proxy.url}/v1/messages", json={"messages": ["via proxy"]})
        assert r.json()["echo"] == ["via proxy"]
    assert rec.recorded_count == 1


def test_masking_and_sse_format() -> None:
    assert "sk-" not in mask_secrets("key sk-abcdefghijklmnopqrstuv end")
    assert format_sse_event({"event": "x", "data": "a\nb"}) == "event: x\ndata: a\ndata: b\n\n"
