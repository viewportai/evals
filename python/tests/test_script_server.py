"""``ScriptServer`` answers only a loopback Host naming its port, like the replay proxy (TypeScript:
ts/test/adapters/anthropic.test.ts, serveScript)."""

from __future__ import annotations

import http.client
import json
from urllib.parse import urlsplit

from viewportai.evals.testing import reply, script


def status(port: int, host: str) -> int:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        body = json.dumps({"model": "claude-sonnet-4-6", "max_tokens": 10, "messages": []})
        conn.request("POST", "/v1/messages", body=body, headers={"Host": host, "content-type": "application/json"})
        res = conn.getresponse()
        res.read()
        return res.status
    finally:
        conn.close()


def test_script_server_refuses_a_host_that_is_not_its_loopback_address() -> None:
    with script(reply("one"), reply("two")).serve() as server:
        port = urlsplit(server.url).port
        assert port is not None
        assert status(port, f"evil.example:{port}") == 403
        assert status(port, "127.0.0.1:1") == 403
        assert status(port, f"localhost:{port}") == 200
        assert status(port, f"127.0.0.1:{port}") == 200
