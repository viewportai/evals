/**
 * Shared pieces of the trace importers: timestamps, vendor IO values, the prompt and output a trace carries, and the
 * step from spans to imported traces. Python's `_import/_common.py` is the same code; the rules are pinned by
 * spec/conformance/import.
 */
import { isoTimestamp, TRAJECTORY_SCHEMA_URL, type Trajectory } from "@viewportai/core";
import { type SpanRecord, trajectoriesFromSpans } from "../otel/index.js";
import { isPlainObject } from "../util.js";

/** Where an imported trace came from. */
export type TraceFormat = "trajectory" | "segments" | "records" | "otlp" | "langfuse" | "langsmith" | "braintrust";

/** One production trace as a trajectory v1: `input` and `output` set when the trace has them. */
export interface ImportedTrace {
  /** The vendor's trace id, or the trajectory id. */
  id?: string;
  format: TraceFormat;
  trajectory: Trajectory;
}

export type Json = Record<string, unknown>;

export const SOURCE_KEY = "viewport.evals.import.source";
export const TRACE_KEY = "viewport.evals.import.trace_id";

/** How deep imported JSON may nest. Real traces stay far below it; past it the converters would overflow the stack. */
export const MAX_IMPORT_DEPTH = 128;

/**
 * The deepest nesting of objects and arrays in JSON text (strings skipped), counted without parsing so a hostile
 * document cannot overflow the stack first. Stops counting once past `MAX_IMPORT_DEPTH`.
 */
export function jsonDepth(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      if (++depth > max && (max = depth) > MAX_IMPORT_DEPTH) return max;
    } else if (c === 0x5d || c === 0x7d) depth--;
  }
  return max;
}

export const obj = (v: unknown): Json => (isPlainObject(v) ? v : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;

/** A finite number from a number or a numeric string (vendors send decimals as strings), else undefined. */
export function num(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:?\d{2})?$/;

/**
 * Epoch milliseconds of an RFC 3339 timestamp, keeping sub-millisecond digits (LangSmith writes microseconds). A
 * timestamp without a zone is UTC. Undefined when it is not a timestamp.
 */
export function parseTimestamp(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = RFC3339.exec(v.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, frac, zone] = m as unknown as string[];
  let ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (frac) ms += Number(`0.${frac}`) * 1000;
  if (zone && zone !== "Z" && zone !== "z") {
    const sign = zone[0] === "-" ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    ms -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000;
  }
  return ms;
}

/**
 * A vendor IO value: strings that hold a JSON object, array or string are parsed (Langfuse returns IO as raw
 * strings); anything else is kept as it is.
 */
export function ioValue(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t.startsWith("{") && !t.startsWith("[") && !t.startsWith('"')) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

/** The text of message content: a string, or the `text` of its text parts joined with newlines. */
function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  const parts = arr(content)
    .map((p) => (typeof p === "string" ? p : obj(p).type === "text" ? str(obj(p).text) : undefined))
    .filter((p): p is string => p !== undefined);
  return parts.length ? parts.join("\n") : undefined;
}

const USER_ROLES = new Set(["user", "human"]);
const PROMPT_KEYS = ["input", "question", "query", "prompt", "message"];

/** A message's role: `role`, LangChain's `type`, or a serialized LangChain message's class name. */
function roleOf(m: Json): string | undefined {
  const kwargs = obj(m.kwargs);
  if (Object.keys(kwargs).length) {
    const id = arr(m.id);
    const cls = str(id[id.length - 1]) ?? "";
    return cls === "HumanMessage" ? "user" : cls === "AIMessage" ? "assistant" : cls;
  }
  return str(m.role) ?? str(m.type);
}

const contentOf = (m: Json): unknown => (Object.keys(obj(m.kwargs)).length ? obj(m.kwargs).content : m.content);

/**
 * The user's prompt in a trace input: a string; the last user message of a `messages` list (LangGraph and chat
 * models; a list of lists reads its first list); or the string under `input`, `question`, `query`, `prompt` or
 * `message`. Undefined when the input holds none of these.
 */
export function promptOf(input: unknown): string | undefined {
  const v = ioValue(input);
  if (typeof v === "string") return v;
  let messages: unknown = Array.isArray(v) ? v : obj(v).messages;
  if (Array.isArray(messages) && Array.isArray(messages[0])) messages = messages[0];
  const list = arr(messages).map(obj);
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i] as Json;
    if (USER_ROLES.has(roleOf(m) ?? "")) {
      const text = textOf(contentOf(m));
      if (text !== undefined) return text;
    }
  }
  for (const k of PROMPT_KEYS) {
    const s = obj(v)[k];
    if (typeof s === "string") return s;
  }
  return undefined;
}

/**
 * The answer in a trace output: `{ output: x }` reads `x`; a `messages` list reads the last message's text; a
 * message (`{ role, content }`, or a serialized LangChain message) reads its text; anything else is kept.
 */
export function outputOf(output: unknown): unknown {
  let v = ioValue(output);
  const o = obj(v);
  if (isPlainObject(v) && Object.keys(o).length === 1 && "output" in o) v = ioValue(o.output);
  const list = arr(obj(v).messages);
  if (list.length) v = list[list.length - 1];
  const m = obj(v);
  if (isPlainObject(v) && (("role" in m && "content" in m) || "kwargs" in m)) {
    const text = textOf(contentOf(m));
    if (text !== undefined) return text;
  }
  return v;
}

/** A trace's root, for its input and output: the earliest-starting record without a parent. */
export interface TraceRoot {
  input?: unknown;
  output?: unknown;
  /** The root's span, epoch milliseconds: the trajectory's start and wall clock. */
  startMs?: number;
  endMs?: number;
}

/**
 * Spans to imported traces, one per trace id in first-seen order. `roots` gives each trace's input and output;
 * `trajectory.input` is the raw input, `trajectory.output` its answer (`outputOf`). The trajectory id is the trace
 * id and its attributes name the source.
 */
export function tracesFromSpans(
  format: TraceFormat,
  spans: readonly SpanRecord[],
  roots: ReadonlyMap<string, TraceRoot>,
): ImportedTrace[] {
  const seen = new Set(spans.map((s) => s.traceId));
  const built = new Map(trajectoriesFromSpans(spans).map((t) => [t.traceId, t.trajectory]));
  const out: ImportedTrace[] = [];
  for (const traceId of seen) {
    const root = roots.get(traceId) ?? {};
    const t: Trajectory = built.get(traceId) ?? { $schema: TRAJECTORY_SCHEMA_URL, events: [] };
    const trajectory: Trajectory = { ...t, id: traceId };
    if (root.startMs !== undefined) {
      trajectory.started_at = isoTimestamp(root.startMs);
      trajectory.latency_ms = Math.max(0, Math.floor((root.endMs ?? root.startMs) - root.startMs + 0.5));
    }
    if (root.input !== undefined && root.input !== null) trajectory.input = ioValue(root.input);
    const answer = root.output === undefined || root.output === null ? undefined : outputOf(root.output);
    if (answer !== undefined && answer !== null) trajectory.output = answer;
    trajectory.attributes = { [SOURCE_KEY]: format, [TRACE_KEY]: traceId };
    out.push({ id: traceId, format, trajectory });
  }
  return out;
}

/** The root of each trace: the earliest-starting record without a parent (first in input order on a tie). */
export function rootsOf<T>(
  records: readonly T[],
  traceOf: (r: T) => string,
  isRoot: (r: T) => boolean,
  startOf: (r: T) => number,
): Map<string, T> {
  const out = new Map<string, T>();
  for (const r of records) {
    if (!isRoot(r)) continue;
    const prev = out.get(traceOf(r));
    if (prev === undefined || startOf(r) < startOf(prev)) out.set(traceOf(r), r);
  }
  return out;
}

/** Span attributes a model call maps through: GenAI conventions plus Viewport's cost key. */
export interface ModelAttributes {
  model?: string;
  provider?: string;
  /** Input tokens including cache reads and writes. */
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  costUsd?: number;
}

export function modelAttributes(a: ModelAttributes): Json {
  const out: Json = { "gen_ai.operation.name": "chat" };
  const set = (k: string, v: unknown) => {
    if (v !== undefined) out[k] = v;
  };
  set("gen_ai.request.model", a.model);
  set("gen_ai.provider.name", a.provider);
  set("gen_ai.usage.input_tokens", a.input);
  set("gen_ai.usage.output_tokens", a.output);
  set("gen_ai.usage.cache_read.input_tokens", a.cacheRead);
  set("gen_ai.usage.cache_write.input_tokens", a.cacheWrite);
  set("gen_ai.usage.reasoning.output_tokens", a.reasoning);
  set("viewport.usage.cost_usd", a.costUsd);
  return out;
}

/**
 * Tool span attributes. Arguments and results are kept as JSON values (not re-serialized), so the OTel mapping's
 * `parseArgs` passes them through; a result of `null` is kept as null.
 */
export function toolAttributes(name: string, args: unknown, result: unknown, callId?: string): Json {
  const out: Json = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name };
  out["gen_ai.tool.call.arguments"] = args === undefined || args === null ? {} : args;
  if (result !== undefined) out["gen_ai.tool.call.result"] = result;
  if (callId !== undefined) out["gen_ai.tool.call.id"] = callId;
  return out;
}

export const agentAttributes = (name: string): Json => ({
  "gen_ai.operation.name": "invoke_agent",
  "gen_ai.agent.name": name,
});
