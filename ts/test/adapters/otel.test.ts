import { context, trace as otelTrace, SpanStatusCode } from "@opentelemetry/api";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import { describe, expect, it } from "vitest";
import { trace } from "../../src/index.js";
import { importOtlp, spanProcessor, spanToEvent } from "../../src/otel/index.js";

const offline = { fixture: false, instrument: false, clock: new FakeClock(), ids: new SequentialIds() } as const;

describe("otel spanProcessor", () => {
  it("maps GenAI spans from a real tracer provider, parented to the agent span", async () => {
    const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor()] });
    const tracer = provider.getTracer("test");
    const t = await trace(async () => {
      const agent = tracer.startSpan("invoke_agent support", {
        attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support" },
      });
      const ctx = otelTrace.setSpan(context.active(), agent);
      const chat = tracer.startSpan(
        "chat claude",
        {
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.request.model": "claude-sonnet-4-6",
            "gen_ai.provider.name": "anthropic",
            "gen_ai.response.id": "msg_1",
            "gen_ai.response.finish_reasons": ["tool_use"],
            "gen_ai.usage.input_tokens": 812,
            "gen_ai.usage.output_tokens": 64,
            "gen_ai.usage.cache_read.input_tokens": 600,
          },
        },
        ctx,
      );
      chat.end();
      const tool = tracer.startSpan(
        "execute_tool lookup_order",
        {
          attributes: {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": "lookup_order",
            "gen_ai.tool.call.id": "toolu_1",
            "gen_ai.tool.call.arguments": '{"order_id":"A-1001"}',
            "error.type": "NotFound",
          },
        },
        ctx,
      );
      tool.setStatus({ code: SpanStatusCode.ERROR, message: "no such order" });
      tool.end();
      agent.end();
      return "done";
    }, offline);
    const agentId = t.agents[0]?.id;
    expect(t.agents.map((a) => a.name)).toEqual(["support"]);
    expect(t.modelCalls).toMatchObject([
      {
        parent_id: agentId,
        model: "claude-sonnet-4-6",
        response_id: "msg_1",
        finish_reason: "tool_use",
        usage: { input_tokens: 812, output_tokens: 64, cache_read_tokens: 600 },
        attributes: { "viewport.evals.source": "spans" },
      },
    ]);
    expect(t.toolCalls).toMatchObject([
      {
        parent_id: agentId,
        tool_name: "lookup_order",
        call_id: "toolu_1",
        args: { order_id: "A-1001" },
        error: { type: "NotFound", message: "no such order" },
      },
    ]);
  });

  it("is silent outside a trace scope", () => {
    const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor()] });
    expect(() =>
      provider
        .getTracer("t")
        .startSpan("x", { attributes: { "gen_ai.operation.name": "chat" } })
        .end(),
    ).not.toThrow();
  });
});

describe("otel attribute fallbacks", () => {
  const span = (name: string, attributes: Record<string, unknown>) => ({
    spanId: "s",
    traceId: "t",
    name,
    attributes,
    startMs: 0,
    endMs: 5,
  });

  it("reads OpenInference spans", () => {
    expect(
      spanToEvent(
        span("llm", {
          "openinference.span.kind": "LLM",
          "llm.model_name": "gpt-5",
          "llm.token_count.prompt": 9,
          "llm.token_count.completion": 2,
        }),
      ),
    ).toMatchObject({ type: "model_call", model: "gpt-5", usage: { input_tokens: 9, output_tokens: 2 } });
    expect(
      spanToEvent(
        span("t", {
          "openinference.span.kind": "TOOL",
          "tool.name": "search",
          "input.value": '{"q":"x"}',
          "output.value": "[1]",
        }),
      ),
    ).toMatchObject({ type: "tool_call", tool_name: "search", args: { q: "x" }, result: [1] });
    expect(spanToEvent(span("Agent", { "openinference.span.kind": "AGENT" }))).toMatchObject({
      type: "agent",
      name: "Agent",
    });
  });

  it("reads AI SDK legacy ai.* spans and custom attribute maps", () => {
    expect(
      spanToEvent(
        span("ai.generateText.doGenerate", { "ai.model.id": "m", "ai.usage.promptTokens": 3, "ai.response.id": "r" }),
      ),
    ).toMatchObject({ type: "model_call", model: "m", response_id: "r", usage: { input_tokens: 3 } });
    expect(spanToEvent(span("ai.toolCall", { "ai.toolCall.name": "x", "ai.toolCall.args": "{}" }))).toMatchObject({
      type: "tool_call",
      tool_name: "x",
      args: {},
    });
    expect(
      spanToEvent(span("c", { "gen_ai.operation.name": "chat", "my.model": "custom" }), { model: ["my.model"] }),
    ).toMatchObject({ model: "custom" });
    expect(spanToEvent(span("db.query", {}))).toBeUndefined();
  });

  it("imports OTLP JSON, one trajectory per trace, reparenting past non-GenAI spans", () => {
    const attr = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const runs = importOtlp({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "t1",
                  spanId: "a",
                  name: "agent",
                  startTimeUnixNano: "0",
                  endTimeUnixNano: "9000000",
                  attributes: [attr("gen_ai.operation.name", "invoke_agent")],
                },
                {
                  traceId: "t1",
                  spanId: "h",
                  parentSpanId: "a",
                  name: "http",
                  startTimeUnixNano: "0",
                  endTimeUnixNano: "5000000",
                },
                {
                  traceId: "t1",
                  spanId: "m",
                  parentSpanId: "h",
                  name: "chat",
                  startTimeUnixNano: "0",
                  endTimeUnixNano: "4000000",
                  attributes: [attr("gen_ai.operation.name", "chat")],
                },
                {
                  traceId: "t2",
                  spanId: "n",
                  name: "chat",
                  startTimeUnixNano: "0",
                  endTimeUnixNano: "1000000",
                  attributes: [attr("gen_ai.operation.name", "chat")],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]?.events.map((e) => [e.id, e.parent_id ?? null])).toEqual([
      ["m", "a"],
      ["a", null],
    ]);
  });
});
