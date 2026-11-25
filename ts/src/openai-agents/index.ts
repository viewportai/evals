/**
 * Capture for the OpenAI Agents SDK (`@openai/agents`).
 *
 * Installed automatically by `trace()`: a `TracingProcessor` added with `addTraceProcessor`, which keeps your own
 * exporters. Span mapping:
 *
 * | span         | event                                                                              |
 * |--------------|------------------------------------------------------------------------------------|
 * | `agent`      | `agent` (name), parent of everything the agent did                                 |
 * | `response`   | `model_call` with `response_id`, model and usage from the Responses API response   |
 * | `generation` | `model_call` with model and usage (Chat Completions models)                        |
 * | `function`   | `tool_call` (args parsed from the JSON input, result or the span's error)          |
 * | `handoff`    | `handoff` (from_agent, to_agent)                                                   |
 * | `guardrail`  | `guardrail` (name, triggered)                                                      |
 *
 * The SDK disables tracing when `NODE_ENV=test` (vitest sets it). In that case only, and unless
 * `OPENAI_AGENTS_DISABLE_TRACING` is set, `autoInstrument()` enables tracing with this processor as the only one,
 * so tests capture trajectories and nothing is exported. Function spans carry no tool call id; it is recovered from
 * the preceding Responses API span when the run records sensitive data (the default), and is absent otherwise.
 */
import {
  addTraceProcessor,
  getGlobalTraceProvider,
  setTraceProcessors,
  setTracingDisabled,
  type TracingProcessor,
} from "@openai/agents";
import type { Event } from "@viewportai/core";
import {
  type CaptureOptions,
  compact,
  emitCaptured,
  isRecord,
  modelCallEvent,
  parseArgs,
  toolCallEvent,
  usageOf,
} from "../capture/index.js";
import { responsesUsage } from "../openai/index.js";

export type { CaptureOptions } from "../capture/index.js";

type Json = Record<string, unknown>;

interface SpanLike {
  spanId: string;
  parentId: string | null;
  spanData: Json & { type: string };
  startedAt: string | null;
  endedAt: string | null;
  error: { message: string; data?: Json } | null;
}

const latencyOf = (s: SpanLike): number | undefined => {
  if (!s.startedAt || !s.endedAt) return undefined;
  const ms = Date.parse(s.endedAt) - Date.parse(s.startedAt);
  return Number.isFinite(ms) ? ms : undefined;
};

/** A TracingProcessor that turns Agents SDK spans into Viewport events. Usually installed for you. */
export function viewportProcessor(options: CaptureOptions = {}): TracingProcessor {
  /** Every span's parent, so events can point at their nearest emitted ancestor (an agent span). */
  const parents = new Map<string, string | null>();
  const agents = new Set<string>();
  /** Function calls the model asked for (from Responses API spans), to give function spans their call id. */
  const requested: Array<{ name: string; arguments: string; callId: string }> = [];
  const callIdFor = (name: string, args: unknown): string | undefined => {
    const i = requested.findIndex((r) => r.name === name && r.arguments === args);
    return i < 0 ? undefined : requested.splice(i, 1)[0]?.callId;
  };

  const ancestor = (parentId: string | null): string | undefined => {
    let id = parentId;
    for (let hops = 0; id && hops < 1000; hops++) {
      if (agents.has(id)) return `oai_${id}`;
      id = parents.get(id) ?? null;
    }
    return undefined;
  };

  const toEvent = (s: SpanLike): Event | undefined => {
    const d = s.spanData;
    const base = compact({
      id: `oai_${s.spanId}`,
      parent_id: ancestor(s.parentId),
      started_at: s.startedAt ?? undefined,
      latency_ms: latencyOf(s),
    });
    const error = s.error ? { type: "ToolError", message: String(s.error.data?.error ?? s.error.message) } : undefined;
    switch (d.type) {
      case "agent":
        return { ...base, type: "agent", name: String(d.name), ...(error ? { error } : {}) } as Event;
      case "response": {
        const r = isRecord(d._response) ? d._response : {};
        for (const o of (r.output as unknown[] | undefined) ?? []) {
          if (isRecord(o) && o.type === "function_call" && typeof o.call_id === "string") {
            requested.push({ name: String(o.name), arguments: String(o.arguments), callId: o.call_id });
          }
        }
        const e = modelCallEvent({
          model: String(r.model ?? "unknown"),
          provider: "openai",
          ...(typeof d.response_id === "string" ? { response_id: d.response_id } : {}),
          ...(responsesUsage(r.usage) ? { usage: responsesUsage(r.usage) } : {}),
          ...(s.error ? { error: Object.assign(new Error(s.error.message), { name: "ModelError" }) } : {}),
        });
        return { ...e, ...base } as Event;
      }
      case "generation": {
        const u = isRecord(d.usage) ? d.usage : {};
        const details = isRecord(u.details) ? u.details : {};
        const usage = usageOf({
          input: u.input_tokens,
          output: u.output_tokens,
          cacheRead:
            details.cached_tokens ??
            (isRecord(details.input_tokens_details) ? details.input_tokens_details.cached_tokens : undefined),
        });
        const e = modelCallEvent({
          model: String(d.model ?? "unknown"),
          provider: "openai",
          ...(usage ? { usage } : {}),
        });
        return { ...e, ...base } as Event;
      }
      case "function":
        return {
          ...toolCallEvent({
            tool_name: String(d.name),
            ...compact({ call_id: callIdFor(String(d.name), d.input) }),
            args: parseArgs(d.input),
            ...(error ? { error } : { result: parseArgs(d.output) }),
          }),
          ...base,
        } as Event;
      case "handoff":
        return { ...base, type: "handoff", ...compact({ from_agent: d.from_agent, to_agent: d.to_agent }) } as Event;
      case "guardrail":
        return { ...base, type: "guardrail", name: d.name, triggered: d.triggered === true } as unknown as Event;
      default:
        return undefined;
    }
  };

  return {
    async onTraceStart() {},
    async onTraceEnd() {},
    async onSpanStart(span) {
      const s = span as unknown as SpanLike;
      parents.set(s.spanId, s.parentId);
      if (s.spanData.type === "agent") agents.add(s.spanId);
    },
    async onSpanEnd(span) {
      const s = span as unknown as SpanLike;
      const e = toEvent(s);
      parents.delete(s.spanId);
      if (e) emitCaptured(e, "framework", options);
      if (s.spanData.type === "agent") agents.delete(s.spanId);
    },
    async shutdown() {},
    async forceFlush() {},
  };
}

const INSTALLED = Symbol.for("viewportai.evals.openai-agents.processor");

/** True when the SDK's global tracing is off (it creates no-op traces). */
function tracingDisabled(): boolean {
  const probe = getGlobalTraceProvider().createTrace({ name: "viewport-probe" }) as { traceId?: string };
  return !probe.traceId || probe.traceId === "no-op";
}

/** Add the processor globally. Idempotent across duplicate copies of this package. */
export function autoInstrument(): void {
  const g = globalThis as { [INSTALLED]?: boolean };
  if (g[INSTALLED]) return;
  const processor = viewportProcessor();
  const env = process.env;
  const explicitlyOff = env.OPENAI_AGENTS_DISABLE_TRACING !== undefined && env.OPENAI_AGENTS_DISABLE_TRACING !== "";
  if (env.NODE_ENV === "test" && !explicitlyOff && tracingDisabled()) {
    // Off only because of NODE_ENV=test: capture, but export nowhere.
    setTraceProcessors([processor]);
    setTracingDisabled(false);
  } else {
    addTraceProcessor(processor);
  }
  g[INSTALLED] = true;
}
