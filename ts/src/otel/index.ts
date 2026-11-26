/**
 * Capture from OpenTelemetry spans: OTel GenAI semantic conventions, OpenInference, and the AI SDK's legacy `ai.*`
 * spans. No OpenTelemetry package is a dependency; everything here is structural.
 *
 * ```ts
 * import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
 * import { spanProcessor } from "@viewportai/evals/otel";
 *
 * const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor()] });
 * ```
 *
 * `spanProcessor()` emits an event when a span ends, inside the `trace()` scope that ended it. `importOtlp(doc)`
 * maps an OTLP JSON export (`{ resourceSpans }`) to trajectories, one per trace id, for `viewport-evals import`.
 *
 * GenAI conventions are still in Development, so the attribute map is data: pass `attributes` to put your own keys
 * first. Usage follows OTel (`input_tokens` includes cache reads and writes).
 */
import { type Event, isoTimestamp, TRAJECTORY_SCHEMA_URL, type Trajectory } from "@viewportai/core";
import { type CaptureOptions, compact, emitCaptured, parseArgs, usageOf } from "../capture/index.js";

export type { CaptureOptions } from "../capture/index.js";

/** Attribute keys tried in order for each field. */
export interface AttributeMap {
  operation: string[];
  model: string[];
  provider: string[];
  responseId: string[];
  finishReasons: string[];
  inputTokens: string[];
  outputTokens: string[];
  cacheReadTokens: string[];
  cacheWriteTokens: string[];
  reasoningTokens: string[];
  toolName: string[];
  toolCallId: string[];
  toolArgs: string[];
  toolResult: string[];
  agentName: string[];
  errorType: string[];
  /** USD cost of a model call. No GenAI convention exists yet; trace importers set `viewport.usage.cost_usd`. */
  costUsd: string[];
}

export const DEFAULT_ATTRIBUTE_MAP: Readonly<AttributeMap> = Object.freeze({
  operation: ["gen_ai.operation.name"],
  model: ["gen_ai.response.model", "gen_ai.request.model", "llm.model_name", "ai.response.model", "ai.model.id"],
  provider: ["gen_ai.provider.name", "gen_ai.system", "llm.provider", "llm.system", "ai.model.provider"],
  responseId: ["gen_ai.response.id", "ai.response.id"],
  finishReasons: ["gen_ai.response.finish_reasons", "ai.response.finishReason"],
  inputTokens: ["gen_ai.usage.input_tokens", "llm.token_count.prompt", "ai.usage.inputTokens", "ai.usage.promptTokens"],
  outputTokens: [
    "gen_ai.usage.output_tokens",
    "llm.token_count.completion",
    "ai.usage.outputTokens",
    "ai.usage.completionTokens",
  ],
  cacheReadTokens: [
    "gen_ai.usage.cache_read.input_tokens",
    "llm.token_count.prompt_details.cache_read",
    "ai.usage.cachedInputTokens",
  ],
  cacheWriteTokens: [
    "gen_ai.usage.cache_write.input_tokens",
    "gen_ai.usage.cache_creation.input_tokens",
    "llm.token_count.prompt_details.cache_write",
  ],
  reasoningTokens: ["gen_ai.usage.reasoning.output_tokens", "llm.token_count.completion_details.reasoning"],
  toolName: ["gen_ai.tool.name", "tool.name", "ai.toolCall.name"],
  toolCallId: ["gen_ai.tool.call.id", "ai.toolCall.id"],
  toolArgs: ["gen_ai.tool.call.arguments", "tool.parameters", "ai.toolCall.args", "input.value"],
  toolResult: ["gen_ai.tool.call.result", "ai.toolCall.result", "output.value"],
  agentName: ["gen_ai.agent.name", "agent.name"],
  errorType: ["error.type"],
  costUsd: ["viewport.usage.cost_usd"],
});

/** A span in a shape both the live processor and the OTLP importer produce. */
export interface SpanRecord {
  spanId: string;
  parentId?: string;
  traceId: string;
  name: string;
  attributes: Readonly<Record<string, unknown>>;
  /** Epoch milliseconds. */
  startMs: number;
  endMs: number;
  error?: { message: string };
}

type Kind = "model_call" | "tool_call" | "agent";

const MODEL_OPS = new Set(["chat", "text_completion", "generate_content", "responses"]);
const AI_SDK_MODEL_SPANS = /^ai\.(generateText|streamText|generateObject|streamObject)\.do(Generate|Stream)$/;

function kindOf(s: SpanRecord, map: AttributeMap): Kind | undefined {
  const op = first(s.attributes, map.operation);
  if (typeof op === "string") {
    if (MODEL_OPS.has(op)) return "model_call";
    if (op === "execute_tool") return "tool_call";
    if (op === "invoke_agent" || op === "create_agent") return "agent";
  }
  const oi = s.attributes["openinference.span.kind"];
  if (oi === "LLM") return "model_call";
  if (oi === "TOOL") return "tool_call";
  if (oi === "AGENT") return "agent";
  if (AI_SDK_MODEL_SPANS.test(s.name)) return "model_call";
  if (s.name === "ai.toolCall") return "tool_call";
  return undefined;
}

function first(attrs: Readonly<Record<string, unknown>>, keys: readonly string[]): unknown {
  for (const k of keys) if (attrs[k] !== undefined && attrs[k] !== null) return attrs[k];
  return undefined;
}

const str = (v: unknown): string | undefined => (v === undefined ? undefined : String(v));

function mergeMap(over: Partial<AttributeMap> | undefined): AttributeMap {
  const out = { ...DEFAULT_ATTRIBUTE_MAP } as AttributeMap;
  for (const [k, v] of Object.entries(over ?? {}) as Array<[keyof AttributeMap, string[]]>) out[k] = [...v, ...out[k]];
  return out;
}

/** The event for one span, or undefined when the span is not a GenAI operation. `parent_id` is left to the caller. */
export function spanToEvent(s: SpanRecord, attributes?: Partial<AttributeMap>): Event | undefined {
  const map = mergeMap(attributes);
  const kind = kindOf(s, map);
  if (!kind) return undefined;
  const a = s.attributes;
  const errorType = str(first(a, map.errorType));
  const error = s.error ? { type: errorType ?? "Error", message: s.error.message } : undefined;
  const base = {
    id: s.spanId,
    started_at: isoTimestamp(s.startMs),
    latency_ms: Math.max(0, Math.round((s.endMs - s.startMs) * 1000) / 1000),
  };
  if (kind === "model_call") {
    const reasons = first(a, map.finishReasons);
    const finish = Array.isArray(reasons) ? reasons[0] : reasons;
    const usage = usageOf({
      input: first(a, map.inputTokens),
      output: first(a, map.outputTokens),
      cacheRead: first(a, map.cacheReadTokens),
      cacheWrite: first(a, map.cacheWriteTokens),
      reasoning: first(a, map.reasoningTokens),
      costUsd: first(a, map.costUsd),
    });
    return compact({
      type: "model_call",
      ...base,
      model: str(first(a, map.model)) ?? "unknown",
      provider: str(first(a, map.provider)),
      response_id: str(first(a, map.responseId)),
      finish_reason: str(finish),
      usage,
      error,
    }) as unknown as Event;
  }
  if (kind === "tool_call") {
    const result = first(a, map.toolResult);
    return compact({
      type: "tool_call",
      ...base,
      tool_name: str(first(a, map.toolName)) ?? s.name,
      call_id: str(first(a, map.toolCallId)),
      args: parseArgs(first(a, map.toolArgs)),
      ...(error ? { error } : { result: parseArgs(result) }),
    }) as unknown as Event;
  }
  return compact({ type: "agent", ...base, name: str(first(a, map.agentName)) ?? s.name, error }) as unknown as Event;
}

// ---------------------------------------------------------------- live: a SpanProcessor

/** The structural subset of an OpenTelemetry SDK `ReadableSpan` read here (SDK 1.x and 2.x). */
interface ReadableSpanLike {
  name: string;
  spanContext(): { traceId: string; spanId: string };
  parentSpanContext?: { spanId: string };
  parentSpanId?: string;
  startTime: [number, number];
  endTime: [number, number];
  status: { code: number; message?: string };
  attributes: Record<string, unknown>;
}

/** The structural shape of an OpenTelemetry SDK `SpanProcessor`. */
export interface ViewportSpanProcessor {
  onStart(span: unknown, parentContext: unknown): void;
  onEnd(span: unknown): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

const hrMs = (t: [number, number]): number => t[0] * 1000 + t[1] / 1e6;
const STATUS_ERROR = 2;

function recordOf(span: ReadableSpanLike): SpanRecord {
  const ctx = span.spanContext();
  const parent = span.parentSpanContext?.spanId ?? span.parentSpanId;
  return {
    spanId: ctx.spanId,
    traceId: ctx.traceId,
    ...(parent ? { parentId: parent } : {}),
    name: span.name,
    attributes: span.attributes,
    startMs: hrMs(span.startTime),
    endMs: hrMs(span.endTime),
    ...(span.status.code === STATUS_ERROR ? { error: { message: span.status.message ?? "" } } : {}),
  };
}

export interface SpanProcessorOptions extends CaptureOptions {
  /** Attribute keys to try before the defaults. */
  attributes?: Partial<AttributeMap>;
}

/**
 * An OpenTelemetry `SpanProcessor` that turns GenAI spans into Viewport events as they end. Add it to your tracer
 * provider; it never exports anything. Events are parented to the nearest enclosing agent span.
 */
export function spanProcessor(options: SpanProcessorOptions = {}): ViewportSpanProcessor {
  const map = mergeMap(options.attributes);
  const parents = new Map<string, string | undefined>();
  const agents = new Set<string>();
  const nearestAgent = (id: string | undefined): string | undefined => {
    for (let hops = 0; id && hops < 1000; hops++) {
      if (agents.has(id)) return id;
      id = parents.get(id);
    }
    return undefined;
  };
  return {
    onStart(span) {
      const s = span as ReadableSpanLike;
      const ctx = s.spanContext();
      parents.set(ctx.spanId, s.parentSpanContext?.spanId ?? s.parentSpanId);
      const atStart: SpanRecord = {
        spanId: ctx.spanId,
        traceId: ctx.traceId,
        name: s.name,
        attributes: s.attributes,
        startMs: 0,
        endMs: 0,
      };
      if (kindOf(atStart, map) === "agent") agents.add(ctx.spanId);
    },
    onEnd(span) {
      const rec = recordOf(span as ReadableSpanLike);
      const e = spanToEvent(rec, options.attributes);
      if (e) {
        const parent = nearestAgent(rec.parentId);
        emitCaptured({ ...e, ...(parent ? { parent_id: parent } : {}) } as Event, "spans", options);
      }
      parents.delete(rec.spanId);
      agents.delete(rec.spanId);
    },
    async forceFlush() {},
    async shutdown() {},
  };
}

// ---------------------------------------------------------------- files: OTLP JSON

interface OtlpValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpValue[] };
}

const otlpValue = (v: OtlpValue | undefined): unknown => {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(otlpValue);
  return undefined;
};

type Json = Record<string, unknown>;
const nanosToMs = (v: unknown): number => (typeof v === "string" || typeof v === "number" ? Number(v) / 1e6 : 0);

/** Spans from an OTLP JSON export (`{ resourceSpans: [{ scopeSpans: [{ spans }] }] }`). */
export function otlpSpans(doc: unknown): SpanRecord[] {
  const out: SpanRecord[] = [];
  const d = (doc ?? {}) as Json;
  for (const rs of (d.resourceSpans as Json[] | undefined) ?? []) {
    for (const ss of (rs.scopeSpans as Json[] | undefined) ?? []) {
      for (const span of (ss.spans as Json[] | undefined) ?? []) {
        const attributes: Record<string, unknown> = {};
        for (const kv of (span.attributes as Array<{ key: string; value: OtlpValue }> | undefined) ?? []) {
          attributes[kv.key] = otlpValue(kv.value);
        }
        const status = (span.status ?? {}) as { code?: number | string; message?: string };
        const failed = status.code === 2 || status.code === "STATUS_CODE_ERROR";
        out.push({
          spanId: String(span.spanId ?? ""),
          traceId: String(span.traceId ?? ""),
          ...(span.parentSpanId ? { parentId: String(span.parentSpanId) } : {}),
          name: String(span.name ?? ""),
          attributes,
          startMs: nanosToMs(span.startTimeUnixNano),
          endMs: nanosToMs(span.endTimeUnixNano),
          ...(failed ? { error: { message: status.message ?? "" } } : {}),
        });
      }
    }
  }
  return out;
}

/**
 * Map spans to trajectories, one per trace id (in first-seen order), events in completion order (stable for ties).
 * Each event is parented to its nearest ancestor span that is also an event. Shared by the OTLP importer and the
 * Langfuse, LangSmith and Braintrust importers, which map their records to spans first.
 */
export function trajectoriesFromSpans(
  spans: readonly SpanRecord[],
  options: { attributes?: Partial<AttributeMap> } = {},
): Array<{ traceId: string; trajectory: Trajectory }> {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const byTrace = new Map<string, Array<{ span: SpanRecord; event: Event }>>();
  for (const span of spans) {
    const event = spanToEvent(span, options.attributes);
    if (!event) continue;
    byTrace.set(span.traceId, [...(byTrace.get(span.traceId) ?? []), { span, event }]);
  }
  return [...byTrace].map(([traceId, items]) => {
    const emitted = new Set(items.map((i) => i.span.spanId));
    const events = [...items]
      .sort((x, y) => x.span.endMs - y.span.endMs)
      .map(({ span, event }) => {
        let parent = span.parentId;
        for (let hops = 0; parent && !emitted.has(parent) && hops < 1000; hops++) parent = byId.get(parent)?.parentId;
        return (parent ? { ...event, parent_id: parent } : event) as Event;
      });
    const start = Math.min(...items.map((i) => i.span.startMs));
    const end = Math.max(...items.map((i) => i.span.endMs));
    return {
      traceId,
      trajectory: {
        $schema: TRAJECTORY_SCHEMA_URL,
        started_at: isoTimestamp(start),
        latency_ms: Math.round(end - start),
        events,
      },
    };
  });
}

/**
 * Map OTLP JSON GenAI spans to trajectories, one per trace id (in first-seen order), events in completion order.
 * Each event is parented to its nearest ancestor span that is also an event.
 */
export function importOtlp(doc: unknown, options: { attributes?: Partial<AttributeMap> } = {}): Trajectory[] {
  return trajectoriesFromSpans(otlpSpans(doc), options).map((t) => t.trajectory);
}
