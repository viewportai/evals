"""Core records a writeOnly tool argument as "[redacted hmac:<12 hex>]" (core c38c768).

Replayed tool results must still match the live call, and trace import must keep the marker. The TS twin is
ts/test/replay/secret-args.test.ts.
"""

from __future__ import annotations

from typing import Any, cast

from viewportai.core import derive_redact_key, mask_secrets

from viewportai.evals import redact_trajectory
from viewportai.evals._replay.tools import RecordedTools, matches_masked

SCHEMA = {"type": "object", "properties": {"to": {"type": "string"}, "api_key": {"type": "string", "writeOnly": True}}}
RECORD_KEY = derive_redact_key("recorded-in-another-process-0123456789abcdef")
LIVE = {"to": "ana@example.com", "api_key": "sk-live-real-value"}
RECORDED = cast("dict[str, Any]", mask_secrets(SCHEMA, LIVE, RECORD_KEY))


def test_core_masks_the_recorded_argument() -> None:
    assert str(RECORDED["api_key"]).startswith("[redacted hmac:")
    assert RECORDED["to"] == "ana@example.com"


def test_a_recorded_marker_matches_the_live_value_and_everything_else_must_be_equal() -> None:
    server = RecordedTools(
        {
            "events": [
                {"type": "tool_call", "tool_name": "send_email", "args": RECORDED, "result": "first"},
                {"type": "tool_call", "tool_name": "send_email", "args": RECORDED, "result": "second"},
            ]
        }
    )
    assert server.take("send_email", {**LIVE, "to": "bob@example.com"}) is None
    assert server.take("send_email", {"to": "ana@example.com"}) is None  # the secret is missing
    first = server.take("send_email", LIVE)
    assert first is not None and first.result == "first"
    second = server.take("send_email", {**LIVE, "api_key": "a-different-secret"})
    assert second is not None and second.result == "second"
    assert server.take("send_email", LIVE) is None


def test_matches_masked_nested_arrays_and_null() -> None:
    m = "[redacted hmac:0123456789ab]"
    assert matches_masked({"a": [1, {"s": m}]}, {"a": [1, {"s": {"any": "shape"}}]})
    assert not matches_masked({"a": [1, {"s": m}]}, {"a": [2, {"s": "x"}]})
    assert not matches_masked({"s": m}, {"s": None})
    assert not matches_masked({"s": m}, {"s": "x", "extra": 1})


def test_trace_import_keeps_the_marker_even_under_a_key_it_would_redact() -> None:
    t = {
        "events": [
            {"type": "tool_call", "tool_name": "send_email", "args": {"api_key": RECORDED["api_key"], "password": "x"}}
        ]
    }
    out = redact_trajectory(t)["events"][0]["args"]
    assert out["api_key"] == RECORDED["api_key"]
    assert out["password"] == "[REDACTED]"
