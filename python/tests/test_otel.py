from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.trace import Status, StatusCode

from viewportai.evals import trace
from viewportai.evals.cli import CliIo, main
from viewportai.evals.otel import SpanRecord, import_otlp, span_processor, span_to_event


def test_live_span_processor() -> None:
    provider = TracerProvider()
    provider.add_span_processor(span_processor())  # type: ignore[arg-type]
    tracer = provider.get_tracer("test")
    with (
        trace(fixture=False) as t,
        tracer.start_as_current_span(
            "invoke_agent support", attributes={"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support"}
        ),
    ):
        with tracer.start_as_current_span(
            "chat m",
            attributes={
                "gen_ai.operation.name": "chat",
                "gen_ai.request.model": "m",
                "gen_ai.response.id": "r1",
                "gen_ai.response.finish_reasons": ("tool_calls",),
                "gen_ai.usage.input_tokens": 10,
                "gen_ai.usage.output_tokens": 2,
                "gen_ai.usage.cache_read.input_tokens": 4,
            },
        ):
            pass
        with tracer.start_as_current_span(
            "execute_tool lookup",
            attributes={
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "lookup",
                "gen_ai.tool.call.arguments": '{"id": 1}',
            },
        ) as span:
            span.set_status(Status(StatusCode.ERROR, "not found"))
        with tracer.start_as_current_span("unrelated"):
            pass
    assert [m.response_id for m in t.model_calls] == ["r1"]
    assert t.model_calls[0].finish_reason == "tool_calls"
    assert t.model_calls[0].usage is not None and t.model_calls[0].usage.cache_read_tokens == 4
    assert t.tool_calls[0].args == {"id": 1}
    assert t.tool_calls[0].error is not None and t.tool_calls[0].error.message == "not found"
    assert t.within("support").tool_names == ["lookup"]


def otlp() -> dict[str, Any]:
    def kv(k: str, v: Any) -> dict[str, Any]:
        if isinstance(v, bool):
            return {"key": k, "value": {"boolValue": v}}
        if isinstance(v, int):
            return {"key": k, "value": {"intValue": str(v)}}
        if isinstance(v, float):
            return {"key": k, "value": {"doubleValue": v}}
        if isinstance(v, list):
            items: list[str] = v  # pyright: ignore[reportUnknownVariableType]
            return {"key": k, "value": {"arrayValue": {"values": [{"stringValue": x} for x in items]}}}
        return {"key": k, "value": {"stringValue": v}}

    spans: list[dict[str, Any]] = [
        {"traceId": "t1", "spanId": "a", "name": "agent", "startTimeUnixNano": "1000000", "endTimeUnixNano": "9000000",
         "attributes": [kv("openinference.span.kind", "AGENT"), kv("agent.name", "support")]},
        {"traceId": "t1", "spanId": "w", "parentSpanId": "a", "name": "wrapper", "startTimeUnixNano": "1000000", "endTimeUnixNano": "8000000", "attributes": []},
        {"traceId": "t1", "spanId": "m", "parentSpanId": "w", "name": "ai.generateText.doGenerate", "startTimeUnixNano": "1000000",
         "endTimeUnixNano": "2000000", "attributes": [kv("ai.model.id", "gpt"), kv("ai.usage.promptTokens", 5), kv("ai.response.finishReason", ["stop"])]},
        {"traceId": "t1", "spanId": "x", "parentSpanId": "a", "name": "ai.toolCall", "startTimeUnixNano": "2000000", "endTimeUnixNano": "3000000",
         "attributes": [kv("ai.toolCall.name", "lookup"), kv("ai.toolCall.result", '{"ok": true}'), kv("flag", True), kv("score", 0.5)]},
        {"traceId": "t2", "spanId": "y", "name": "chat", "startTimeUnixNano": "1", "endTimeUnixNano": "2",
         "status": {"code": 2, "message": "boom"}, "attributes": [kv("gen_ai.operation.name", "chat"), kv("error.type", "RateLimitError")]},
    ]  # fmt: skip
    return {"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]}


def test_import_otlp_and_cli(tmp_path: Path) -> None:
    runs = import_otlp(otlp())
    assert len(runs) == 2
    ev = runs[0]["events"]
    assert [e["type"] for e in ev] == ["model_call", "tool_call", "agent"]
    assert ev[0]["parent_id"] == "a" and ev[0]["finish_reason"] == "stop" and ev[0]["usage"] == {"input_tokens": 5}
    assert ev[1]["result"] == {"ok": True}
    assert runs[1]["events"][0]["error"] == {"type": "RateLimitError", "message": "boom"}
    assert runs[0]["latency_ms"] == 8
    (tmp_path / "trace.json").write_text(json.dumps(otlp()))
    out = io.StringIO()
    code = main(
        ["import", "trace.json", "--case", "x", "--out", "x.fixture.json"],
        CliIo(stdout=out, stderr=io.StringIO(), cwd=str(tmp_path), env={}),
    )
    assert code == 0 and "wrote 2 runs" in out.getvalue()


def test_span_to_event_attribute_override() -> None:
    s = SpanRecord(
        span_id="s",
        trace_id="t",
        name="x",
        attributes={"my.op": "chat", "my.model": "z", "gen_ai.operation.name": "chat"},
    )
    e = span_to_event(s, {"model": ["my.model"]})
    assert e is not None and e["model"] == "z"
    assert span_to_event(SpanRecord(span_id="s", trace_id="t", name="x")) is None
