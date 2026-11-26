/**
 * Langfuse observations to trajectories. Reads the public API's `GET /api/public/v2/observations?traceId=` page
 * (`{ data, meta }`), a trace with its `observations` (the UI export and the v1 trace endpoint), a list of either,
 * or JSONL of observations. `GENERATION` is a model call, `TOOL` a tool call, `AGENT` an agent; every other type
 * only shapes the tree. Langfuse usage buckets are exclusive (`input` excludes cached input), so cache reads and
 * writes are added back: trajectory v1 counts them in `input_tokens`.
 */
import type { SpanRecord } from "../otel/index.js";
import {
  agentAttributes,
  arr,
  type ImportedTrace,
  ioValue,
  type Json,
  modelAttributes,
  num,
  obj,
  parseTimestamp,
  rootsOf,
  str,
  type TraceRoot,
  toolAttributes,
  tracesFromSpans,
} from "./common.js";

const CACHE_READ = ["input_cached_tokens", "cache_read_input_tokens", "input_cache_read"];
const CACHE_WRITE = ["cache_creation_input_tokens", "input_cache_creation", "input_cache_write"];
const REASONING = ["output_reasoning_tokens", "output_reasoning"];

const firstNum = (o: Json, keys: readonly string[]): number | undefined => {
  for (const k of keys) {
    const n = num(o[k]);
    if (n !== undefined) return n;
  }
  return undefined;
};

/** Whether a document looks like Langfuse observations or traces. */
export function isLangfuse(v: unknown): boolean {
  const o = obj(v);
  if (Array.isArray(o.observations)) return true;
  const items = Array.isArray(v) ? v : Array.isArray(o.data) ? o.data : undefined;
  if (!items?.length) return false;
  const first = obj(items[0]);
  return Array.isArray(first.observations) || (typeof first.traceId === "string" && typeof first.type === "string");
}

/** Observations and trace-level input/output from any accepted Langfuse document. */
function collect(doc: unknown): { observations: Json[]; traces: Map<string, TraceRoot> } {
  const observations: Json[] = [];
  const traces = new Map<string, TraceRoot>();
  const fromTrace = (t: Json) => {
    const id = str(t.id);
    for (const o of arr(t.observations)) observations.push({ traceId: id, ...obj(o) });
    if (id !== undefined && ("input" in t || "output" in t)) traces.set(id, { input: t.input, output: t.output });
  };
  const o = obj(doc);
  const items = Array.isArray(doc) ? doc : Array.isArray(o.data) ? o.data : undefined;
  if (items === undefined) fromTrace(o);
  else
    for (const item of items.map(obj)) {
      if (Array.isArray(item.observations)) fromTrace(item);
      else observations.push(item);
    }
  return { observations, traces };
}

function usageOf(o: Json): {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
} {
  const u = obj(o.usageDetails ?? o.usage);
  const cacheRead = firstNum(u, CACHE_READ);
  const cacheWrite = firstNum(u, CACHE_WRITE);
  const uncached = num(u.input);
  const input =
    uncached === undefined && cacheRead === undefined && cacheWrite === undefined
      ? undefined
      : (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return { input, output: num(u.output), cacheRead, cacheWrite, reasoning: firstNum(u, REASONING) };
}

function costOf(o: Json): number | undefined {
  return num(o.totalCost) ?? num(obj(o.costDetails).total) ?? num(o.calculatedTotalCost);
}

function spanOf(o: Json): SpanRecord | undefined {
  const type = (str(o.type) ?? "").toUpperCase();
  const id = str(o.id);
  const traceId = str(o.traceId);
  if (id === undefined || traceId === undefined) return undefined;
  const startMs = parseTimestamp(o.startTime) ?? 0;
  const endMs = parseTimestamp(o.endTime) ?? startMs;
  const name = str(o.name) ?? type.toLowerCase();
  let attributes: Json = {};
  if (type === "GENERATION") attributes = modelAttributes({ model: str(o.model), ...usageOf(o), costUsd: costOf(o) });
  else if (type === "TOOL") attributes = toolAttributes(name, ioValue(o.input), ioValue(o.output));
  else if (type === "AGENT") attributes = agentAttributes(name);
  const failed = str(o.level) === "ERROR";
  const parent = str(o.parentObservationId);
  return {
    spanId: id,
    traceId,
    ...(parent ? { parentId: parent } : {}),
    name,
    attributes,
    startMs,
    endMs,
    ...(failed ? { error: { message: str(o.statusMessage) ?? "" } } : {}),
  };
}

/** Langfuse observations to imported traces, one per trace id in first-seen order. */
export function langfuseTraces(doc: unknown): ImportedTrace[] {
  const { observations, traces } = collect(doc);
  const spans = observations.map(spanOf).filter((s): s is SpanRecord => s !== undefined);
  const roots = new Map<string, TraceRoot>(traces);
  const rootObs = rootsOf(
    observations.filter((o) => str(o.traceId) !== undefined && str(o.id) !== undefined),
    (o) => str(o.traceId) as string,
    (o) => !str(o.parentObservationId),
    (o) => parseTimestamp(o.startTime) ?? 0,
  );
  for (const [traceId, o] of rootObs) {
    const t = roots.get(traceId) ?? {};
    const startMs = parseTimestamp(o.startTime) ?? 0;
    roots.set(traceId, {
      input: t.input === undefined || t.input === null ? o.input : t.input,
      output: t.output === undefined || t.output === null ? o.output : t.output,
      startMs,
      endMs: parseTimestamp(o.endTime) ?? startMs,
    });
  }
  return tracesFromSpans("langfuse", spans, roots);
}
