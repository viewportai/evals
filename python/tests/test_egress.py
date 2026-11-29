"""Adversarial-review findings, reproduced first and pinned here (the TS twin is ts/test/replay/egress.test.ts).

1. Strict replay failed open: hosts outside the default list and non-httpx clients went live in CI.
2. Record mode changed what the caller saw: binary bodies corrupted, secrets masked in the live response.
4. A committed ``mode = "auto"`` silently overrode the CI default.
8. Redaction was narrow and never reached fixture trajectories.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import socket
import threading
import urllib.request
from collections.abc import Iterator
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import boto3  # pyright: ignore[reportMissingTypeStubs]
import httpx
import pytest
import requests
from botocore.config import Config  # pyright: ignore[reportMissingTypeStubs]
from openai import OpenAI
from viewportai.core import emit

from viewportai.evals import LoadedCase, MemoryFixtureStore, RunOptions, arun_cases, resolve_config, run_case
from viewportai.evals._fixture import case_hash, fixture_path_for
from viewportai.evals._replay import (
    DEFAULT_HOSTS,
    ReplayBlockedError,
    ReplaySession,
    mask_secrets,
    mask_trajectory,
    replay_scope,
)
from viewportai.evals._replay.normalize import host_matcher
from viewportai.evals._run.mode import resolve_mode
from viewportai.evals.cli import CliIo, main
from viewportai.evals.openai import wrap

AUDIO = bytes([0xFF, 0xFB, 0x90, 0x64, 0x00, 0x0F, 0xF0, 0x00, 0xC3, 0x28, 0x80, 0xFE, 0x00, 0x01])
"""Bytes that are not UTF-8: decoding them as text would turn them into U+FFFD."""
LOSSY = b'{"id": 12345678901234567890, "temperature": 1.0, "auth": "Bearer abcdefgh12345678"}'
"""JSON a parse-and-print round trip would change: a big integer, ``1.0``, and a bearer token."""
STREAM = b'event: a\ndata: {"x":1.0}\n\nevent: b\ndata: sk-proj-' + b"ABCDEFGHIJKLMNOPQRSTUVWX\n\n"
CHAT = json.dumps(
    {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1,
        "model": "m",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "hi"}, "finish_reason": "stop"}],
    }
).encode()


class Server:
    """A local endpoint: ``127.0.0.1`` plays the provider; ``localhost`` (same server) plays a host nobody listed."""

    def __init__(self) -> None:
        self.hits = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def _reply(self) -> None:
                outer.hits += 1
                n = int(self.headers.get("content-length") or 0)
                self.rfile.read(n)
                kind, body = {
                    "/audio": ("audio/mpeg", AUDIO),
                    "/lossy": ("application/json", LOSSY),
                    "/stream": ("text/event-stream", STREAM),
                }.get(self.path, ("application/json", CHAT))
                self.send_response(200)
                self.send_header("content-type", kind)
                self.send_header("x-request-id", "req_1")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = _reply

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def srv() -> Iterator[Server]:
    s = Server()
    yield s
    s.close()


def strict(**kw: Any) -> ReplaySession:
    return ReplaySession(mode="replay", hosts=["127.0.0.1"], **kw)


# -- finding 1 -----------------------------------------------------------------------------------------------------


def test_blocks_httpx_to_an_unlisted_host_and_counts_it(srv: Server) -> None:
    s = strict()
    with replay_scope(s), httpx.Client() as c, pytest.raises(ReplayBlockedError) as err:
        c.get(f"http://localhost:{srv.port}/json")
    assert err.value.code == "evals.replay_blocked"
    assert f"localhost:{srv.port} (httpx)" in str(err.value)
    assert "replay.hosts" in str(err.value)
    assert srv.hits == 0
    assert [(b.host, b.port, b.transport) for b in s.blocked] == [("localhost", srv.port, "httpx")]


def test_blocks_a_raw_socket(srv: Server) -> None:
    s = strict()
    with replay_scope(s), pytest.raises(ReplayBlockedError):
        socket.create_connection(("localhost", srv.port))
    assert srv.hits == 0
    assert [(b.host, b.transport) for b in s.blocked] == [("localhost", "socket")]


def test_blocks_requests_and_urllib(srv: Server) -> None:
    s = strict()
    with replay_scope(s):
        with pytest.raises(ReplayBlockedError):
            requests.get(f"http://localhost:{srv.port}/json", timeout=5)
        with pytest.raises(ReplayBlockedError):
            urllib.request.urlopen(f"http://localhost:{srv.port}/json", timeout=5)
    assert srv.hits == 0
    assert [b.transport for b in s.blocked] == ["socket", "socket"]


def test_blocks_boto3_even_on_a_provider_host(srv: Server) -> None:
    """boto3 is not served by replay: even a listed host is refused at the socket layer rather than going live."""
    make_client: Any = boto3.client  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
    client = make_client(
        "bedrock-runtime",
        region_name="us-east-1",
        endpoint_url=f"http://127.0.0.1:{srv.port}",
        aws_access_key_id="AKIA" + "EXAMPLEEXAMPLE00",
        aws_secret_access_key="secret",
        config=Config(retries={"max_attempts": 1}),
    )
    s = strict()
    # botocore wraps any transport error in its own HTTPClientError; the session still counts the attempt.
    with replay_scope(s), pytest.raises(Exception, match="replay blocked a live connection"):
        client.converse(modelId="m", messages=[{"role": "user", "content": [{"text": "hi"}]}])
    assert srv.hits == 0
    # Every attempt is counted, botocore's own retry included.
    assert {(b.host, b.port, b.transport) for b in s.blocked} == {("127.0.0.1", srv.port, "socket")}


def test_blocks_asyncio_connections_the_path_aiohttp_takes(srv: Server) -> None:
    s = strict()

    async def go() -> None:
        with replay_scope(s):
            await asyncio.open_connection("localhost", srv.port)

    with pytest.raises(ReplayBlockedError):
        asyncio.run(go())
    assert srv.hits == 0
    assert [b.transport for b in s.blocked] == ["socket"]


def test_guards_the_windows_proactor_which_connects_without_socket_connect(srv: Server) -> None:
    """asyncio on Windows connects through ``IocpProactor.connect`` (``ConnectEx``). The guard wraps it there; a
    stand-in proactor class exercises the same wrapper on every OS."""
    from viewportai.evals._replay import transport

    class Proactor:
        def connect(self, conn: socket.socket, address: Any) -> str:
            return "connected"

    original = transport._patch_proactor(Proactor)  # pyright: ignore[reportPrivateUsage]
    s = strict()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        with replay_scope(s), pytest.raises(ReplayBlockedError):
            Proactor().connect(sock, ("localhost", srv.port))
        assert [b.transport for b in s.blocked] == ["socket"]
        with replay_scope(strict(allow_hosts=["localhost"])):
            assert Proactor().connect(sock, ("localhost", srv.port)) == "connected"
        assert Proactor().connect(sock, ("localhost", srv.port)) == "connected"  # outside strict replay
    finally:
        sock.close()
        Proactor.connect = original  # type: ignore[method-assign]
    assert srv.hits == 0


def test_blocks_loopback_unless_allow_hosts_lists_it(srv: Server) -> None:
    allowed = strict(allow_hosts=["localhost"])
    with replay_scope(allowed):
        assert requests.get(f"http://localhost:{srv.port}/json", timeout=5).status_code == 200
        with httpx.Client() as c:
            assert c.get(f"http://localhost:{srv.port}/json").status_code == 200
        socket.create_connection(("localhost", srv.port)).close()
    assert allowed.blocked == []


def test_does_not_block_outside_strict_replay(srv: Server) -> None:
    for mode in ("record", "auto", "passthrough"):
        s = ReplaySession(mode=mode, hosts=["127.0.0.1"])  # type: ignore[arg-type]
        with replay_scope(s):
            assert requests.get(f"http://localhost:{srv.port}/json", timeout=5).status_code == 200
        assert s.blocked == []


def test_a_wrapped_client_registers_its_base_url_host(srv: Server) -> None:
    def ask() -> str | None:
        client = wrap(OpenAI(base_url=f"http://127.0.0.1:{srv.port}/v1", api_key="sk-test", max_retries=0))
        r = client.chat.completions.create(model="m", messages=[{"role": "user", "content": "hi"}])
        return r.choices[0].message.content

    # No `hosts` entry: only the wrapper tells the session about 127.0.0.1.
    recorder = ReplaySession(mode="record")
    with replay_scope(recorder):
        ask()
    assert [e["host"] for e in recorder.exchanges] == ["127.0.0.1"]
    before = srv.hits
    player = ReplaySession(mode="replay", exchanges=recorder.exchanges)
    with replay_scope(player):
        assert ask() == "hi"
    assert srv.hits == before


def test_covers_the_hosted_providers_by_default() -> None:
    match = host_matcher(DEFAULT_HOSTS)
    for url in (
        "https://openrouter.ai/api/v1/chat/completions",
        "https://api.portkey.ai/v1/chat/completions",
        "https://api.groq.com/openai/v1/chat/completions",
        "https://api.mistral.ai/v1/chat/completions",
        "https://api.together.xyz/v1/chat/completions",
        "https://api.fireworks.ai/inference/v1/chat/completions",
        "https://api.deepseek.com/chat/completions",
        "https://api.x.ai/v1/chat/completions",
        "https://api.cerebras.ai/v1/chat/completions",
        "https://my-res.openai.azure.com/openai/deployments/d/chat/completions",
        "https://my-res.services.ai.azure.com/models/chat/completions",
        "https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse",
        "https://us-central1-aiplatform.googleapis.com/v1/projects/p",
        "https://aiplatform.googleapis.com/v1/projects/p",
    ):
        assert match(httpx.URL(url)), url
    assert not match(httpx.URL("https://example.com/v1"))


def _fixture_store(c: dict[str, Any], file: str) -> MemoryFixtureStore:
    run: dict[str, Any] = {
        "exchanges": [],
        "trajectory": {"events": [{"type": "model_call", "model": "m"}], "output": "ok"},
    }
    return MemoryFixtureStore({fixture_path_for(c, file): {"id": c["id"], "case_hash": case_hash(c), "runs": [run]}})


def test_the_case_errors_even_when_the_agent_swallows_the_blocked_call(srv: Server) -> None:
    c: dict[str, Any] = {"id": "swallow", "input": "x", "expect": {"output": "ok"}}
    file = "evals/swallow.yaml"
    store = _fixture_store(c, file)

    def agent(_: Any) -> str:
        emit({"type": "model_call", "model": "m"})
        # An agent that hides network errors must not hide a live call.
        with contextlib.suppress(Exception):
            requests.get(f"http://localhost:{srv.port}/json", timeout=5)
        return "ok"

    opts = RunOptions(config=resolve_config(agent=agent), mode="replay", ci=True, store=store)
    lc = LoadedCase(c, file, 0)
    v = run_case(lc, opts)
    assert v["status"] == "error"
    assert v["error"] == {
        "code": "evals.replay_blocked",
        "message": f"replay blocked localhost:{srv.port} (socket); replay only serves recorded responses. Add a model "
        "provider's host to replay.hosts and re-record, or add your own service to replay.allow_hosts (or fake it)",
    }
    assert v["blocked"] == 1
    report = asyncio.run(arun_cases([lc], opts))
    assert report["blocked"] == 1
    assert report["ok"] is False
    assert srv.hits == 0


def test_allow_hosts_on_the_case_lets_its_own_service_through(srv: Server) -> None:
    c: dict[str, Any] = {
        "id": "svc",
        "input": "x",
        "replay": {"allow_hosts": ["localhost"]},
        "expect": {"output": "ok"},
    }
    file = "evals/svc.yaml"

    def agent(_: Any) -> str:
        emit({"type": "model_call", "model": "m"})
        requests.get(f"http://localhost:{srv.port}/json", timeout=5).raise_for_status()
        return "ok"

    v = run_case(
        LoadedCase(c, file, 0),
        RunOptions(config=resolve_config(agent=agent), mode="replay", store=_fixture_store(c, file)),
    )
    assert v["status"] == "pass"
    assert "blocked" not in v


# -- finding 2 -----------------------------------------------------------------------------------------------------


def _record_and_replay(srv: Server, path: str) -> tuple[httpx.Response, httpx.Response, dict[str, Any]]:
    recorder = ReplaySession(mode="record", hosts=["127.0.0.1"])
    with replay_scope(recorder), httpx.Client() as c:
        live = c.post(f"http://127.0.0.1:{srv.port}{path}", content=b"{}")
    player = strict(exchanges=recorder.exchanges)
    with replay_scope(player), httpx.Client() as c:
        replayed = c.post(f"http://127.0.0.1:{srv.port}{path}", content=b"{}")
    return live, replayed, dict(recorder.exchanges[0])


def test_binary_bodies_pass_through_are_stored_as_base64_and_replay_exactly(srv: Server) -> None:
    live, replayed, exchange = _record_and_replay(srv, "/audio")
    assert live.content == AUDIO
    assert live.headers["x-request-id"] == "req_1"
    assert exchange["response"] == {
        "status": 200,
        "headers": {"content-type": "audio/mpeg"},
        "body": base64.b64encode(AUDIO).decode(),
        "encoding": "base64",
    }
    assert replayed.headers["content-type"] == "audio/mpeg"
    assert replayed.content == AUDIO


def test_json_is_untouched_live_masked_only_in_storage_and_replayed_as_stored(srv: Server) -> None:
    live, replayed, exchange = _record_and_replay(srv, "/lossy")
    assert live.content == LOSSY
    assert exchange["response"]["body"] == LOSSY.decode().replace("Bearer abcdefgh12345678", "Bearer [REDACTED]")
    assert replayed.text == exchange["response"]["body"]


def test_sse_bytes_are_untouched_on_the_recording_run(srv: Server) -> None:
    live, _, exchange = _record_and_replay(srv, "/stream")
    assert live.content == STREAM
    assert exchange["response"]["events"] == [{"event": "a", "data": '{"x":1.0}'}, {"event": "b", "data": "[REDACTED]"}]


# -- finding 4 -----------------------------------------------------------------------------------------------------


def test_ci_ignores_a_committed_live_mode_unless_overridden() -> None:
    assert resolve_mode(ci=True, config="auto").mode == "replay"
    assert "ignored" in (resolve_mode(ci=True, config="auto").warning or "")
    assert resolve_mode(ci=True, config="auto", ci_override=True).mode == "auto"
    assert "cost money" in (resolve_mode(ci=True, config="record", ci_override=True).warning or "")
    assert resolve_mode(ci=True, config="rescore").warning is None
    assert resolve_mode(ci=True, config="auto", env="live").mode == "live"
    assert resolve_mode(ci=True, config="auto", flag="record").mode == "record"
    assert resolve_mode(ci=False, config="auto") == resolve_mode(ci=False, config="auto", ci_override=True)


def _cli(tmp: Path, *argv: str, env: dict[str, str]) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    code = main(
        list(argv), CliIo(stdout=out, stderr=err, cwd=str(tmp), env=env, now=lambda: datetime(2026, 1, 1, tzinfo=UTC))
    )
    return code, out.getvalue(), err.getvalue()


def test_cli_under_ci_runs_replay_and_warns_when_the_config_says_auto(tmp_path: Path) -> None:
    (tmp_path / "agent_mod.py").write_text(
        "from viewportai.core import emit\n"
        "def run(_):\n"
        "    emit({'type': 'model_call', 'model': 'm'})\n"
        "    return 'ok'\n"
    )
    (tmp_path / "evals").mkdir()
    (tmp_path / "evals" / "a.yaml").write_text("id: a\ninput: x\nexpect:\n  output: ok\n")
    toml = '[tool.viewport.evals]\nagent = "agent_mod:run"\nmode = "auto"\n'
    (tmp_path / "pyproject.toml").write_text(toml)
    code, out, err = _cli(tmp_path, "run", env={"CI": "true"})
    assert "(replay)" in out
    assert code == 1  # no fixture: replay errors instead of calling a model
    assert err.count("warning:") == 1
    assert 'the config file\'s mode "auto" is ignored' in err

    (tmp_path / "pyproject.toml").write_text(toml + "ci_override = true\n")
    code, out, err = _cli(tmp_path, "run", env={"CI": "true"})
    assert code == 0
    assert "(auto)" in out
    assert 'mode is "auto" (from the config file with ciOverride)' in err


# -- finding 8 -----------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "masked"),
    [
        ("token ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789", "token [REDACTED]"),
        ("gho_" + "abcdefghijklmnopqrstuvwxyz0123456789AB", "[REDACTED]"),
        ("github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", "[REDACTED]"),
        ("sk_live_" + "51Habcdefghijklmnop", "[REDACTED]"),
        ("rk_live_" + "51Habcdefghijklmnop", "[REDACTED]"),
        ("whsec_" + "abcdefghijklmnopqrstuvwx", "[REDACTED]"),
        ("xoxb-" + "1234567890-abcdefghij", "[REDACTED]"),
        (
            "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
            "[REDACTED]",
        ),
        ("postgres://admin:hunter22@db.internal:5432/app", "postgres://[REDACTED]@db.internal:5432/app"),
        ("sk-ant-" + "api03-abcdefghijklmnopqrstuv", "[REDACTED]"),
        ("sk-proj-" + "abcdefghijklmnopqrstuv", "[REDACTED]"),
        ("https://example.com/path and ghp_short", "https://example.com/path and ghp_short"),
        ("key gsk_" + "abcdefghijklmnopqrstuvwxyz0123456789ABCDEF end", "key [REDACTED] end"),
        ("xai-" + "abcdefghijklmnopqrstuvwxyz0123456789ABCDEF", "[REDACTED]"),
        ("HF_TOKEN=hf_" + "abcdefghijklmnopqrstuvwxyzABCDEFGH", "HF_TOKEN=[REDACTED]"),
        ("Bearer ya29." + "a0AfH6SMBabcdefghijklmnopqrstuvwxyz", "Bearer [REDACTED]"),
        ("ya29." + "a0AfH6SMBabcdefghijklmnopqrstuvwxyz-_&x", "[REDACTED]&x"),
        ("gsk_short xai-grok hf_hub ya29.short", "gsk_short xai-grok hf_hub ya29.short"),
    ],
)
def test_masks_the_common_credential_shapes(raw: str, masked: str) -> None:
    assert mask_secrets(raw) == masked


def test_the_fixture_trajectory_is_masked_then_redact_trajectory_runs() -> None:
    store = MemoryFixtureStore()
    c: dict[str, Any] = {"id": "secret", "input": "x", "expect": {"output": {"contains": "token"}}}

    def agent(_: Any) -> str:
        emit(
            {"type": "tool_call", "tool_name": "gh", "args": {"auth": "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789"}}
        )
        emit({"type": "model_call", "model": "m"})
        return "your token is xoxb-" + "1234567890-abcdefghij and internal-id-42"

    def scrub(t: dict[str, Any]) -> dict[str, Any]:
        return {**t, "output": str(t["output"]).replace("internal-id-42", "[ID]")}

    config = resolve_config(agent=agent, replay={"redact_trajectory": scrub})
    v = run_case(LoadedCase(c, "evals/secret.yaml", 0), RunOptions(config=config, mode="record", store=store, ci=False))
    assert v["status"] == "pass"
    stored = store.files[fixture_path_for(c, "evals/secret.yaml")]["runs"][0]["trajectory"]
    assert stored["output"] == "your token is [REDACTED] and [ID]"
    assert "ghp_" not in json.dumps(stored)


def test_mask_trajectory_does_not_mutate_its_input() -> None:
    t: dict[str, Any] = {"events": [], "output": "sk-proj-" + "abcdefghijklmnopqrstuv"}
    assert mask_trajectory(t)["output"] == "[REDACTED]"
    assert t["output"] == "sk-proj-" + "abcdefghijklmnopqrstuv"


def test_exporters_send_masked_payloads() -> None:
    from viewportai.evals.reporters import reporter_for

    spec = Path(__file__).parent.parent.parent / "spec" / "exporters"
    report = json.loads((spec / "report.json").read_text())
    secret = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789"
    report["verdicts"][0]["runs"][0]["trajectory"]["input"] = f"use {secret}"
    report["verdicts"][0]["runs"][0]["trajectory"]["output"] = "db at postgres://admin:hunter22@db.internal/app"
    env = json.loads((spec / "langfuse.golden.json").read_text())["env"]
    for name in ("langfuse", "braintrust", "langsmith", "phoenix"):
        bodies: list[bytes] = []

        def handler(request: httpx.Request, sink: list[bytes] = bodies) -> httpx.Response:
            sink.append(request.content)
            return httpx.Response(200, json={"id": "x"})

        r: Any = reporter_for(name, out=io.StringIO(), env=env)
        r.opts.run_id = "run-1"
        r.opts.now = lambda: 1767225600000
        r.opts.transport = httpx.MockTransport(handler)
        r.opts.sleep = lambda _s: None  # pyright: ignore[reportUnknownLambdaType]
        r.on_run_end(report)
        joined = b"\n".join(bodies)
        assert bodies, name
        assert secret.encode() not in joined, name
        assert b"hunter22" not in joined, name
