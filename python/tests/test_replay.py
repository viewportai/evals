from __future__ import annotations

import json
import re
from pathlib import Path

import httpx
import pytest

from fake_upstream import FakeUpstream
from viewportai.evals._fake_secrets import expand_fakes
from viewportai.evals._replay import (
    DEFAULT_IGNORE,
    UPSTREAM_HEADER,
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
from viewportai.evals._replay.proxy import authorize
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
    rec = ReplaySession(mode="record")
    with start_replay_proxy(rec, upstream=upstream.url, upstream_scheme="http") as proxy:
        assert re.fullmatch(r"http://127\.0\.0\.1:\d+/[0-9a-f]{64}", proxy.url)
        assert proxy.env["ANTHROPIC_BASE_URL"] == f"{proxy.url}/__upstream/api.anthropic.com"
        r = httpx.post(f"{proxy.url}/v1/messages", json={"messages": ["via proxy"]})
        assert r.json()["echo"] == ["via proxy"]
    assert rec.recorded_count == 1
    assert len(rec.exchanges) == 1  # the configured upstream is the child's provider: recorded


def _raw(url: str, path: str, headers: dict[str, str] | None = None) -> httpx.Response:
    """A request to the proxy's port with an exact path and Host header."""
    base = httpx.URL(url)
    with httpx.Client() as c:
        req = c.build_request("POST", f"http://127.0.0.1:{base.port}{path}", json={}, headers=headers or {})
        return c.send(req)


def test_proxy_is_not_an_open_relay(upstream: FakeUpstream) -> None:
    s = ReplaySession(mode="record")
    with start_replay_proxy(s, upstream_scheme="http") as proxy:
        token_path = httpx.URL(proxy.url).path
        route = f"/__upstream/{upstream.host}/v1/chat"
        # DNS rebinding: the right token, but the browser sends the attacker's host name.
        r = _raw(proxy.url, token_path + route, {"host": "evil.example:80"})
        assert (r.status_code, r.headers["x-viewport-error"]) == (403, "evals.replay_proxy_forbidden")
        # Another local process without the token, or with a wrong one.
        assert _raw(proxy.url, route).status_code == 403
        assert _raw(proxy.url, "/" + "0" * 64 + route).status_code == 403
        assert _raw(proxy.url, "/v1/chat", {UPSTREAM_HEADER: upstream.url}).status_code == 403
        # The token, but an upstream that is no provider host (cloud metadata, here a local server).
        r = _raw(proxy.url, token_path + route)
        assert (r.status_code, r.headers["x-viewport-error"]) == (403, "evals.replay_proxy_forbidden_upstream")
        r = _raw(proxy.url, token_path + "/v1/chat", {UPSTREAM_HEADER: "http://169.254.169.254"})
        assert r.status_code == 403
    assert upstream.requests == []
    assert s.exchanges == []


def test_proxy_relays_allow_listed_hosts_without_recording(upstream: FakeUpstream) -> None:
    s = ReplaySession(mode="record", allow_hosts=[upstream.host])
    with start_replay_proxy(s, upstream_scheme="http") as proxy:
        r = httpx.post(f"{proxy.url}/__upstream/{upstream.host}/v1/chat", json={"messages": ["x"]})
        assert r.json()["echo"] == ["x"]
    assert s.exchanges == []
    assert s.recorded_count == 0


@pytest.mark.parametrize(
    ("path", "host", "expected"),
    [
        ("/{t}/v1/messages", "127.0.0.1:5", "/v1/messages"),
        ("/{t}", "localhost:5", "/"),
        ("/{t}?x=1", "LOCALHOST:5", "/?x=1"),
        ("/{t}x/v1", "127.0.0.1:5", None),
        ("/v1/{t}", "127.0.0.1:5", None),
        ("/{t}/v1", "127.0.0.1:6", None),
        ("/{t}/v1", "127.0.0.2:5", None),
        ("/{t}/v1", None, None),
    ],
)
def test_proxy_authorize(path: str, host: str | None, expected: str | None) -> None:
    token = "a" * 64
    assert authorize(path.format(t=token), host, 5, token) == expected


def test_masking_and_sse_format() -> None:
    assert "sk-" not in mask_secrets("key sk-abcdefghijklmnopqrstuv end")
    assert format_sse_event({"event": "x", "data": "a\nb"}) == "event: x\ndata: a\ndata: b\n\n"
