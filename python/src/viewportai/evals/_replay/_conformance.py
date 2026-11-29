"""Replay vectors (spec/conformance/replay), byte-identical to ``ts/src/replay/conformance.ts``.

One ``op`` per vector: ``redact``, ``store``, ``egress``, ``blocked``, ``mode``, ``ci``, ``child_env``, ``orphan``. See
the TS twin for each output.
"""

from __future__ import annotations

import base64
from typing import TYPE_CHECKING, Any, cast

from .._messages import msg
from .._run.mode import resolve_mode
from ._types import Exchange, WireResponse
from .normalize import blackhole_env, mask_secrets
from .redact import blocked_targets
from .session import ReplaySession, decide_egress, refuse, serve, serve_wire, stored_response

if TYPE_CHECKING:
    from collections.abc import Mapping


def _session(v: Mapping[str, Any]) -> ReplaySession:
    return ReplaySession(
        mode=v.get("mode", "replay"), hosts=v.get("hosts") or [], allow_hosts=v.get("allow_hosts") or []
    )


def run_replay_vector(v: Mapping[str, Any]) -> object:  # noqa: PLR0911 - one return per op
    op = v.get("op")
    if op == "redact":
        return mask_secrets(v.get("input", ""))
    if op == "store":
        r: Mapping[str, Any] = v.get("response") or {"status": 200}
        body = base64.b64decode(r["body_base64"]) if "body_base64" in r else str(r.get("body_text", "")).encode()
        raw_headers: Mapping[str, str] = r.get("headers") or {}
        headers = {k.lower(): x for k, x in raw_headers.items()}
        wire = WireResponse(r["status"], headers, body)
        stored = stored_response(wire)
        exchange = cast("Exchange", {"key": "", "method": "POST", "host": "h", "path": "/", "request": {}})
        exchange["response"] = stored
        replayed = serve(exchange, replayed=True)
        return {
            "stored": stored,
            "live_untouched": b"".join(serve_wire(wire).chunks) == body,
            "replayed": {
                "headers": replayed.headers,
                "body_base64": base64.b64encode(b"".join(replayed.chunks)).decode(),
            },
        }
    if op == "egress":
        return _session(v).egress(v.get("host", ""), v.get("port", 443))
    if op == "blocked":
        s = _session(v)
        attempts: list[Mapping[str, Any]] = v.get("attempts") or []
        for a in attempts:
            if s.egress(a["host"], a["port"]) == "block":  # a transport that serves recordings refuses only `block`
                s.block(a["host"], a["port"], a["transport"])
        blocked = s.blocked
        message = msg("verdict.replay_blocked", {"targets": blocked_targets(blocked)}) if blocked else None
        return {"blocked": len(blocked), "message": message}
    if op == "mode":
        r2 = resolve_mode(
            ci=v.get("ci", False),
            flag=v.get("flag"),
            env=v.get("env"),
            config=v.get("config"),
            ci_override=v.get("ci_override", False),
        )
        return {"mode": r2.mode} if r2.warning is None else {"mode": r2.mode, "warning": r2.warning}
    if op == "ci":
        from .._run.runner import is_ci  # noqa: PLC0415 - the runner imports the replay package

        return {"ci": is_ci(v.get("vars") or {})}
    if op == "child_env":
        return blackhole_env(v.get("allow_hosts") or [])
    if op == "orphan":
        specs: list[Mapping[str, Any]] = v.get("sessions") or []
        sessions = [ReplaySession(mode="replay", allow_hosts=x.get("allow_hosts") or []) for x in specs]
        host, port = v.get("host", ""), v.get("port", 443)
        egress = decide_egress(sessions, host, port, own=False)
        if egress == "block":
            refuse(sessions, host, port, "net")
        return {"egress": egress, "blocked": [len(x.blocked) for x in sessions]}
    raise ValueError(f"replay vector {v.get('name')}: unknown op {op!r}")
