/**
 * Capture for the Vercel AI SDK (`ai`).
 *
 * AI SDK 7: installed automatically by `trace()` through `registerTelemetry` (global, additive, and shared by
 * duplicate copies of `ai`). Model calls come from `onLanguageModelCallEnd` (usage, cache breakdown, response id),
 * tool calls from `onToolExecutionStart` / `onToolExecutionEnd`, and tool calls the SDK rejected before running
 * (unknown tool, invalid input) from `onStepEnd` as `invalid_tool_call` errors.
 *
 * A call that passes its own `telemetry: { integrations: [...] }` replaces the global ones for that call; add
 * `viewportTelemetry()` to that list. AI SDK 6 has no telemetry registry: wrap the model instead,
 * `wrapLanguageModel({ model, middleware: captureMiddleware() })`.
 */
import type { Usage } from "@viewportai/core";
import * as ai from "ai";
import {
  type CaptureOptions,
  compact,
  emitCaptured,
  isRecord,
  modelCallEvent,
  nextEventId,
  startTimer,
  type Timer,
  toolCallEvent,
  usageOf,
} from "../capture/index.js";

export type { CaptureOptions } from "../capture/index.js";

type Json = Record<string, unknown>;

/** AI SDK usage (`inputTokens` is the total including cache) to core Usage. */
export function aiSdkUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  const input = u.inputTokens;
  const output = u.outputTokens;
  // LanguageModelUsage (flat totals with details) or the provider spec's nested { total, ... } shape.
  if (isRecord(input) || isRecord(output)) {
    const i = isRecord(input) ? input : {};
    const o = isRecord(output) ? output : {};
    return usageOf({
      input: i.total,
      output: o.total,
      cacheRead: i.cacheRead,
      cacheWrite: i.cacheWrite,
      reasoning: o.reasoning,
    });
  }
  const id = isRecord(u.inputTokenDetails) ? u.inputTokenDetails : {};
  const od = isRecord(u.outputTokenDetails) ? u.outputTokenDetails : {};
  return usageOf({
    input,
    output,
    cacheRead: id.cacheReadTokens ?? u.cachedInputTokens,
    cacheWrite: id.cacheWriteTokens,
    reasoning: od.reasoningTokens ?? u.reasoningTokens,
  });
}

const finishOf = (f: unknown): string | undefined =>
  typeof f === "string" ? f : isRecord(f) && typeof f.unified === "string" ? f.unified : undefined;

const errorInfo = (e: unknown): { type: string; message: string } =>
  e instanceof Error
    ? { type: e.name || "Error", message: e.message }
    : { type: "Error", message: typeof e === "string" ? e : JSON.stringify(e) };

/** The telemetry integration (an `ai` `Telemetry` object). Usually installed for you; see the module docs. */
export function viewportTelemetry(options: CaptureOptions = {}): ai.Telemetry {
  const started = new Map<string, { at: Timer; id: string }>();
  const executed = new Set<string>();
  const integration = {
    onLanguageModelCallEnd(event: Json) {
      const latency = isRecord(event.performance) ? Number(event.performance.responseTimeMs) : undefined;
      const e = modelCallEvent({
        model: String(event.modelId ?? "unknown"),
        provider: String(event.provider ?? "unknown"),
        ...(typeof event.responseId === "string" && event.responseId ? { response_id: event.responseId } : {}),
        ...(finishOf(event.finishReason) ? { finish_reason: finishOf(event.finishReason) as string } : {}),
        ...(aiSdkUsage(event.usage) ? { usage: aiSdkUsage(event.usage) } : {}),
      });
      if (latency !== undefined && Number.isFinite(latency)) e.latency_ms = latency;
      emitCaptured(e, "framework", options);
    },
    onToolExecutionStart(event: Json) {
      const call = isRecord(event.toolCall) ? event.toolCall : {};
      const id = String(call.toolCallId ?? event.callId);
      started.set(id, { at: startTimer(), id: nextEventId() });
    },
    onToolExecutionEnd(event: Json) {
      const call = isRecord(event.toolCall) ? event.toolCall : {};
      const callId = String(call.toolCallId ?? event.callId);
      executed.add(callId);
      const start = started.get(callId);
      started.delete(callId);
      const out = isRecord(event.toolOutput) ? event.toolOutput : undefined;
      const failed = out ? out.type === "tool-error" : event.success === false;
      const result = out ? out.output : event.output;
      const error = out ? out.error : event.error;
      const ms = typeof event.toolExecutionMs === "number" ? event.toolExecutionMs : start?.at.elapsed();
      emitCaptured(
        toolCallEvent(
          compact({
            id: start?.id,
            tool_name: String(call.toolName ?? "unknown"),
            call_id: callId,
            args: call.input,
            ...(failed ? { error: errorInfo(error) } : { result }),
            started_at: start?.at.startedAt,
            latency_ms: ms,
          }),
        ),
        "framework",
        options,
      );
    },
    onStepEnd(event: Json) {
      // Calls the SDK rejected before running (unknown tool, invalid input) never reach onToolExecution*.
      // Ids are forgotten once their step ends, so a reused id in a later run is seen fresh.
      for (const c of (event.toolCalls as unknown[] | undefined) ?? []) {
        if (!isRecord(c)) continue;
        const ran = executed.delete(String(c.toolCallId));
        if (c.invalid !== true || ran) continue;
        const message = c.error instanceof Error ? c.error.message : String(c.error ?? "invalid tool call");
        emitCaptured(
          toolCallEvent({
            tool_name: String(c.toolName),
            call_id: String(c.toolCallId),
            args: c.input,
            error: { type: "invalid_tool_call", message },
          }),
          "framework",
          options,
        );
      }
    },
  };
  return integration as unknown as ai.Telemetry;
}

const INSTALLED = Symbol.for("viewportai.evals.ai-sdk.telemetry");

/**
 * Register the integration globally (AI SDK 7). Idempotent across duplicate copies of this package. A no-op on
 * AI SDK 6, which has no telemetry registry.
 */
export function autoInstrument(): void {
  const g = globalThis as { [INSTALLED]?: boolean };
  const register = (ai as { registerTelemetry?: (...t: ai.Telemetry[]) => void }).registerTelemetry;
  if (g[INSTALLED] || typeof register !== "function") return;
  register(viewportTelemetry());
  g[INSTALLED] = true;
}

// ---------------------------------------------------------------- middleware (AI SDK 6, or explicit use)

/** The structural subset of an AI SDK language model middleware implemented here (v3 and v4 specs). */
interface CaptureMiddlewareImpl {
  readonly specificationVersion: "v3";
  wrapGenerate(options: {
    doGenerate: () => PromiseLike<Json>;
    model: { provider: string; modelId: string };
  }): Promise<Json>;
  wrapStream(options: {
    doStream: () => PromiseLike<Json>;
    model: { provider: string; modelId: string };
  }): Promise<Json>;
}

/**
 * A language model middleware that records one `model_call` per provider request. Use it on AI SDK 6, or when the
 * global telemetry registry is off: `wrapLanguageModel({ model, middleware: captureMiddleware() })`.
 */
export function captureMiddleware(options: CaptureOptions = {}): ai.LanguageModelMiddleware {
  const record = (model: { provider: string; modelId: string }, timer: Timer, r: Json, error?: unknown) => {
    const response = isRecord(r.response) ? r.response : {};
    emitCaptured(
      modelCallEvent({
        model: String(response.modelId ?? model.modelId),
        provider: model.provider,
        ...(typeof response.id === "string" ? { response_id: response.id } : {}),
        ...(finishOf(r.finishReason) ? { finish_reason: finishOf(r.finishReason) as string } : {}),
        ...(aiSdkUsage(r.usage) ? { usage: aiSdkUsage(r.usage) } : {}),
        timer,
        ...(error !== undefined ? { error } : {}),
      }),
      "client",
      options,
    );
  };
  const middleware: CaptureMiddlewareImpl = {
    specificationVersion: "v3",
    async wrapGenerate({ doGenerate, model }) {
      const timer = startTimer();
      try {
        const r = await doGenerate();
        record(model, timer, r);
        return r;
      } catch (err) {
        record(model, timer, {}, err);
        throw err;
      }
    },
    async wrapStream({ doStream, model }) {
      const timer = startTimer();
      const r = await doStream();
      const seen: Json = {};
      const stream = r.stream as ReadableStream<Json>;
      const observed = stream.pipeThrough(
        new TransformStream<Json, Json>({
          transform(part, controller) {
            if (part.type === "response-metadata") seen.response = { ...(seen.response as Json), ...part };
            if (part.type === "finish") Object.assign(seen, { usage: part.usage, finishReason: part.finishReason });
            if (part.type === "error") seen.error = part.error;
            controller.enqueue(part);
          },
          flush() {
            record(model, timer, seen, seen.error);
          },
        }),
      );
      return { ...r, stream: observed };
    },
  };
  return middleware as unknown as ai.LanguageModelMiddleware;
}
