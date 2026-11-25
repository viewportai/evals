import { parseTrajectory, type Trajectory, type TrajectoryEvent } from "../trajectory.js";

/**
 * Import an OpenTelemetry trace into a trajectory. Accepts:
 *   - OTLP/JSON export: { resourceSpans: [{ scopeSpans: [{ spans: [...] }] }] }
 *   - a plain array of spans, or { spans: [...] }
 * Span attributes may be OTLP key/value lists or plain objects.
 *
 * Spans are classified with the OpenTelemetry GenAI semantic conventions:
 *   model call: gen_ai.operation.name in (chat, text_completion, generate_content, invoke_model)
 *               or any span carrying gen_ai.usage.* token counts
 *   tool call:  gen_ai.operation.name = execute_tool (name from gen_ai.tool.name)
 * Attribute names are configurable for tracers that use other conventions.
 */
export interface OtelImportOptions {
  /** Final output, when the trace does not carry it. */
  output?: unknown;
  attributes?: Partial<typeof DEFAULT_ATTRS>;
}

const DEFAULT_ATTRS = {
  operation: "gen_ai.operation.name",
  requestModel: "gen_ai.request.model",
  responseModel: "gen_ai.response.model",
  inputTokens: "gen_ai.usage.input_tokens",
  outputTokens: "gen_ai.usage.output_tokens",
  legacyInputTokens: "gen_ai.usage.prompt_tokens",
  legacyOutputTokens: "gen_ai.usage.completion_tokens",
  cacheReadTokens: "gen_ai.usage.cache_read_input_tokens",
  cost: "gen_ai.usage.cost",
  toolName: "gen_ai.tool.name",
  toolArgs: "gen_ai.tool.call.arguments",
  toolResult: "gen_ai.tool.call.result",
  toolCallId: "gen_ai.tool.call.id",
  outputMessages: "gen_ai.output.messages",
  finishReason: "gen_ai.response.finish_reasons",
};

const MODEL_OPS = new Set(["chat", "text_completion", "generate_content", "invoke_model"]);

interface RawSpan {
  name?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: unknown;
  status?: { code?: number | string; message?: string };
}

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: Array<{ key: string; value: OtlpAnyValue }> };
}

function anyValue(v: OtlpAnyValue | undefined): unknown {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(anyValue);
  if (v.kvlistValue) return Object.fromEntries((v.kvlistValue.values ?? []).map((kv) => [kv.key, anyValue(kv.value)]));
  return undefined;
}

function attrs(raw: unknown): Record<string, unknown> {
  if (Array.isArray(raw)) {
    return Object.fromEntries(
      raw.map((kv: { key: string; value?: OtlpAnyValue }) => [kv.key, anyValue(kv.value)]),
    );
  }
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  return {};
}

function collectSpans(trace: unknown): RawSpan[] {
  if (Array.isArray(trace)) return trace as RawSpan[];
  const t = trace as { resourceSpans?: unknown[]; spans?: RawSpan[] };
  if (Array.isArray(t.spans)) return t.spans;
  const out: RawSpan[] = [];
  for (const rs of (t.resourceSpans ?? []) as Array<{ scopeSpans?: Array<{ spans?: RawSpan[] }> }>) {
    for (const ss of rs.scopeSpans ?? []) out.push(...(ss.spans ?? []));
  }
  return out;
}

const nanos = (v: string | number | undefined) => (v === undefined ? undefined : BigInt(v));
const tryJson = (v: unknown) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};
const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

function textFromOutputMessages(v: unknown): string | undefined {
  const msgs = tryJson(v);
  if (!Array.isArray(msgs)) return typeof msgs === "string" ? msgs : undefined;
  const texts: string[] = [];
  for (const m of msgs as Array<{ content?: unknown; parts?: Array<{ type?: string; content?: string; text?: string }> }>) {
    if (typeof m.content === "string") texts.push(m.content);
    for (const p of m.parts ?? []) if (p.type === "text" || p.type === undefined) texts.push(p.content ?? p.text ?? "");
  }
  return texts.length ? texts.join("") : undefined;
}

export function fromOtelTrace(trace: unknown, options: OtelImportOptions = {}): Trajectory {
  const A = { ...DEFAULT_ATTRS, ...options.attributes };
  const spans = collectSpans(trace)
    .map((s) => ({ s, a: attrs(s.attributes), start: nanos(s.startTimeUnixNano), end: nanos(s.endTimeUnixNano) }))
    .sort((x, y) => (x.start !== undefined && y.start !== undefined ? (x.start < y.start ? -1 : x.start > y.start ? 1 : 0) : 0));

  const events: TrajectoryEvent[] = [];
  let lastText: string | undefined;
  let minStart: bigint | undefined;
  let maxEnd: bigint | undefined;

  for (const { s, a, start, end } of spans) {
    if (start !== undefined && (minStart === undefined || start < minStart)) minStart = start;
    if (end !== undefined && (maxEnd === undefined || end > maxEnd)) maxEnd = end;
    const latency_ms = start !== undefined && end !== undefined ? Number(end - start) / 1e6 : undefined;
    const op = a[A.operation];
    const inTok = num(a[A.inputTokens] ?? a[A.legacyInputTokens]);
    const outTok = num(a[A.outputTokens] ?? a[A.legacyOutputTokens]);

    if (op === "execute_tool") {
      const failed = s.status?.code === 2 || s.status?.code === "STATUS_CODE_ERROR";
      events.push({
        type: "tool_call",
        name: String(a[A.toolName] ?? s.name ?? "unknown"),
        args: tryJson(a[A.toolArgs]),
        result: tryJson(a[A.toolResult]),
        ...(failed ? { error: s.status?.message || String(a["error.type"] ?? "error") } : {}),
        ...(a[A.toolCallId] !== undefined ? { id: String(a[A.toolCallId]) } : {}),
        ...(latency_ms !== undefined ? { latency_ms } : {}),
      });
    } else if ((typeof op === "string" && MODEL_OPS.has(op)) || inTok !== undefined || outTok !== undefined) {
      const finish = a[A.finishReason];
      events.push({
        type: "model_call",
        model: String(a[A.responseModel] ?? a[A.requestModel] ?? "unknown"),
        input_tokens: inTok ?? 0,
        output_tokens: outTok ?? 0,
        ...(num(a[A.cacheReadTokens]) !== undefined ? { cache_read_tokens: num(a[A.cacheReadTokens])! } : {}),
        ...(num(a[A.cost]) !== undefined ? { cost: num(a[A.cost])! } : {}),
        ...(latency_ms !== undefined ? { latency_ms } : {}),
        ...(finish !== undefined ? { stop_reason: String(Array.isArray(finish) ? finish[0] : finish) } : {}),
      });
      const text = textFromOutputMessages(a[A.outputMessages]);
      if (text !== undefined) lastText = text;
    }
  }

  const t: Trajectory = {
    events,
    output: options.output !== undefined ? options.output : (lastText ?? ""),
  };
  if (minStart !== undefined && maxEnd !== undefined) t.latency_ms = Number(maxEnd - minStart) / 1e6;
  return parseTrajectory(t);
}
