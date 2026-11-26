/**
 * Braintrust project log spans to trajectories. Reads `POST /btql` results (`{ data }`), `/v1/project_logs/{id}/fetch`
 * pages (`{ events }`), a list of spans (the UI's JSON download), or JSONL of spans. `span_attributes.type` `llm` is a
 * model call and `tool` a tool call; other spans only shape the tree. A span id seen twice keeps its last row (a
 * merged update). Times are `metrics.start` / `metrics.end` in Unix seconds; `prompt_tokens` includes cached input.
 */
import { stableJson } from "@viewportai/core";
import type { SpanRecord } from "../otel/index.js";
import {
  arr,
  type ImportedTrace,
  type Json,
  modelAttributes,
  num,
  obj,
  rootsOf,
  str,
  type TraceRoot,
  toolAttributes,
  tracesFromSpans,
} from "./common.js";

const isSpan = (v: unknown): boolean => {
  const o = obj(v);
  return typeof o.span_id === "string" && (typeof o.root_span_id === "string" || "span_attributes" in o);
};

/** Whether a document looks like Braintrust spans. */
export function isBraintrust(v: unknown): boolean {
  const o = obj(v);
  const items = Array.isArray(v) ? v : Array.isArray(o.data) ? o.data : Array.isArray(o.events) ? o.events : undefined;
  return items !== undefined && items.length > 0 && isSpan(items[0]);
}

function collect(doc: unknown): Json[] {
  const o = obj(doc);
  const items = Array.isArray(doc) ? doc : Array.isArray(o.data) ? o.data : arr(o.events);
  const bySpan = new Map<string, Json>();
  const order: string[] = [];
  for (const item of items.map(obj)) {
    const id = str(item.span_id);
    if (id === undefined) continue;
    if (!bySpan.has(id)) order.push(id);
    bySpan.set(id, item);
  }
  return order.map((id) => bySpan.get(id) as Json);
}

const parentOf = (s: Json): string | undefined => str(arr(s.span_parents)[0]);
const traceOf = (s: Json): string => str(s.root_span_id) ?? (str(s.span_id) as string);
const secondsToMs = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Math.floor(n * 1e6 + 0.5) / 1e3;
};

function errorMessage(e: unknown): string | undefined {
  if (e === undefined || e === null || e === "") return undefined;
  if (typeof e === "string") return e;
  const m = obj(e).message;
  return typeof m === "string" ? m : stableJson(e);
}

function spanOf(s: Json): SpanRecord {
  const attrs = obj(s.span_attributes);
  const type = str(attrs.type) ?? "";
  const metrics = obj(s.metrics);
  const meta = obj(s.metadata);
  const startMs = secondsToMs(metrics.start) ?? 0;
  const endMs = secondsToMs(metrics.end) ?? startMs;
  const name = str(attrs.name) ?? type;
  let attributes: Json = {};
  if (type === "llm")
    attributes = modelAttributes({
      model: str(meta.model),
      provider: str(meta.provider),
      input: num(metrics.prompt_tokens),
      output: num(metrics.completion_tokens),
      cacheRead: num(metrics.prompt_cached_tokens),
      cacheWrite: num(metrics.prompt_cache_creation_tokens),
      reasoning: num(metrics.completion_reasoning_tokens),
    });
  else if (type === "tool") attributes = toolAttributes(name, s.input, s.output);
  const message = errorMessage(s.error);
  const parent = parentOf(s);
  return {
    spanId: str(s.span_id) as string,
    traceId: traceOf(s),
    ...(parent ? { parentId: parent } : {}),
    name,
    attributes,
    startMs,
    endMs,
    ...(message !== undefined ? { error: { message } } : {}),
  };
}

/** Braintrust spans to imported traces, one per `root_span_id` in first-seen order. */
export function braintrustTraces(doc: unknown): ImportedTrace[] {
  const rows = collect(doc);
  const rootRows = rootsOf(
    rows,
    traceOf,
    (s) => parentOf(s) === undefined,
    (s) => secondsToMs(obj(s.metrics).start) ?? 0,
  );
  const roots = new Map<string, TraceRoot>();
  for (const [traceId, s] of rootRows) {
    const startMs = secondsToMs(obj(s.metrics).start) ?? 0;
    roots.set(traceId, {
      input: s.input,
      output: s.output,
      startMs,
      endMs: secondsToMs(obj(s.metrics).end) ?? startMs,
    });
  }
  return tracesFromSpans("braintrust", rows.map(spanOf), roots);
}
