"""Re-review findings, reproduced first (the TS twin is ts/test/replay/escape.test.ts).

Traffic that escaped strict replay because it ran with no session (a thread, a pool worker, a child process), late
traffic after a scope ended, and record verdicts that diverged from replay when masking changed an asserted value.
"""

from __future__ import annotations

import asyncio
import shutil
import subprocess
import sys
import threading
import warnings
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx
import pytest
import requests
from viewportai.core import emit

from viewportai.evals import LoadedCase, MemoryFixtureStore, RunOptions, resolve_config, run_case
from viewportai.evals._replay import ReplayBlockedError, ReplaySession, replay_scope
from viewportai.evals._replay.transport import outside_replay


class Server:
    def __init__(self) -> None:
        self.hits = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                outer.hits += 1
                self.send_response(200)
                self.send_header("content-length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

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


def strict(allow_hosts: list[str] | None = None) -> ReplaySession:
    return ReplaySession(mode="replay", allow_hosts=allow_hosts or [])


def test_a_thread_pool_running_requests_is_blocked_and_counted(srv: Server) -> None:
    s = strict()
    with replay_scope(s), ThreadPoolExecutor(1) as pool:
        future = pool.submit(requests.get, f"http://localhost:{srv.port}/", timeout=5)
        with pytest.raises(ReplayBlockedError):
            future.result()
    assert srv.hits == 0
    assert [(b.host, b.transport) for b in s.blocked] == [("localhost", "socket")]


def test_a_thread_running_httpx_is_blocked(srv: Server) -> None:
    s = strict()
    errors: list[BaseException] = []

    def run() -> None:
        try:
            with httpx.Client() as c:
                c.get(f"http://localhost:{srv.port}/")
        except BaseException as e:
            errors.append(e)

    with replay_scope(s):
        t = threading.Thread(target=run)
        t.start()
        t.join()
    assert len(errors) == 1
    assert isinstance(errors[0], ReplayBlockedError)
    assert srv.hits == 0
    assert [b.transport for b in s.blocked] == ["httpx"]


def test_a_session_less_thread_reaches_hosts_an_open_strict_session_allows(srv: Server) -> None:
    s = strict(["localhost"])
    with replay_scope(s), ThreadPoolExecutor(1) as pool:
        assert pool.submit(requests.get, f"http://localhost:{srv.port}/", timeout=5).result().status_code == 200
    assert s.blocked == []


def test_the_harness_own_calls_are_never_blocked(srv: Server) -> None:
    s = strict()

    def judge() -> int:
        with outside_replay():
            return requests.get(f"http://localhost:{srv.port}/", timeout=5).status_code

    with replay_scope(s), ThreadPoolExecutor(1) as pool:
        assert pool.submit(judge).result() == 200
    assert s.blocked == []


def test_blocking_stops_once_the_last_strict_scope_closes(srv: Server) -> None:
    with replay_scope(strict()):
        pass
    assert requests.get(f"http://localhost:{srv.port}/", timeout=5).status_code == 200


def test_children_start_with_a_blackhole_proxy() -> None:
    code = "import os; print(os.environ['http_proxy'], os.environ['HTTPS_PROXY'], os.environ['NO_PROXY'])"
    with replay_scope(strict(["localhost", "*.svc.local"])):
        out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True).stdout
    assert out.strip() == "http://127.0.0.1:9 http://127.0.0.1:9 localhost,127.0.0.1,::1,.svc.local"
    plain = "import os; print(os.environ.get('http_proxy'))"
    env = {"PATH": "/usr/bin:/bin"}
    outside = subprocess.run([sys.executable, "-c", plain], capture_output=True, text=True, check=True, env=env)
    assert outside.stdout.strip() == "None"


def test_asyncio_subprocesses_get_it_too() -> None:
    async def go() -> str:
        with replay_scope(strict()):
            p = await asyncio.create_subprocess_exec(
                sys.executable, "-c", "import os; print(os.environ['ALL_PROXY'])", stdout=asyncio.subprocess.PIPE
            )
            out, _ = await p.communicate()
            return out.decode().strip()

    assert asyncio.run(go()) == "http://127.0.0.1:9"


@pytest.mark.skipif(shutil.which("curl") is None, reason="curl is not installed")
def test_curl_honors_the_blackhole(srv: Server) -> None:
    with replay_scope(strict()):
        r = subprocess.run(
            ["curl", "-s", "-o", "/dev/null", "--max-time", "5", f"http://example.com:{srv.port}/"], check=False
        )
    assert r.returncode != 0  # 7: could not connect to the (blackhole) proxy
    assert srv.hits == 0


def test_late_traffic_after_the_scope_ended_is_refused(srv: Server) -> None:
    s = ReplaySession(mode="record", hosts=["127.0.0.1"])

    async def go() -> BaseException | None:
        async def late() -> None:
            await asyncio.sleep(0.05)
            async with httpx.AsyncClient() as c:
                await c.get(f"http://127.0.0.1:{srv.port}/late")

        with replay_scope(s):
            task = asyncio.ensure_future(late())  # inherits the scope's context, then outlives it
        try:
            await task
        except BaseException as e:
            return e
        return None

    err = asyncio.run(go())
    assert isinstance(err, ReplayBlockedError)
    assert err.after_scope
    assert "after its replay scope ended" in str(err)
    assert srv.hits == 0
    assert s.exchanges == []


def _record(output: str, expect: dict[str, Any], case_id: str = "stripe") -> dict[str, Any]:
    def agent(_: Any) -> str:
        emit({"type": "model_call", "model": "m"})
        return output

    c: dict[str, Any] = {"id": case_id, "input": "x", "expect": expect}
    opts = RunOptions(config=resolve_config(agent=agent), mode="record", store=MemoryFixtureStore(), ci=False)
    return dict(run_case(LoadedCase(c, "evals/stripe.yaml", 0), opts))


def test_record_fails_when_masking_changes_an_asserted_value_and_warns() -> None:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        v = _record(
            "key sk_live_" + "51Habcdefghijklmnop", {"output": {"contains": "sk_live_" + "51Habcdefghijklmnop"}}
        )
    assert v["status"] == "fail"
    assert any("case stripe: masking changed output in the stored trajectory" in str(w.message) for w in caught)


def test_test_keys_are_masked_too_and_asserting_on_one_warns() -> None:
    key = "sk_test_" + "51Habcdefghijklmnop"
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        v = _record(f"key {key}", {"output": {"contains": key}}, case_id="stripe-test")
    assert v["status"] == "fail"
    assert any("case stripe-test: masking changed output in the stored trajectory" in str(w.message) for w in caught)


def test_placeholder_keys_stay_readable_so_record_and_replay_agree() -> None:
    v = _record("key sk_test_xxxxxxxxxxxxxxxx", {"output": {"contains": "sk_test_xxxxxxxxxxxxxxxx"}})
    assert v["status"] == "pass"
