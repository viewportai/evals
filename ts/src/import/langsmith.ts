/**
 * LangSmith runs to trajectories. Reads `GET /api/v2/traces/{trace_id}/runs` (`{ items }`), the deprecated
 * `POST /api/v1/runs/query` (`{ runs }`), a run with nested `child_runs` (the SDK's `read_run(load_child_runs=True)`
 * and the UI export), a list of runs, or JSONL of runs. `run_type` `llm` is a model call and `tool` a tool call (any
 * case: v2 writes `LLM`); chains only shape the tree. `prompt_tokens` already includes cached input.
 */
import type { SpanRecord } from "../otel/index.js";
import {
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

/** Whether a document looks like LangSmith runs. */
export function isLangsmith(v: unknown): boolean {
  const o = obj(v);
  if (typeof o.run_type === "string") return true;
  const items = Array.isArray(v) ? v : Array.isArray(o.runs) ? o.runs : Array.isArray(o.items) ? o.items : undefined;
  return items !== undefined && items.length > 0 && typeof obj(items[0]).run_type === "string";
}

/** Every run in the document, nested `child_runs` flattened depth first, each with its parent filled in. */
function collect(doc: unknown): Json[] {
  const out: Json[] = [];
  const visit = (r: Json, parent: string | undefined) => {
    const run = { ...r };
    if (parent !== undefined && (run.parent_run_id === undefined || run.parent_run_id === null))
      run.parent_run_id = parent;
    out.push(run);
    for (const c of arr(r.child_runs)) visit(obj(c), str(r.id));
  };
  const o = obj(doc);
  const items = Array.isArray(doc) ? doc : Array.isArray(o.runs) ? o.runs : Array.isArray(o.items) ? o.items : [o];
  for (const r of items) visit(obj(r), undefined);
  return out;
}

const parentOf = (r: Json): string | undefined => {
  const p = str(r.parent_run_id);
  if (p) return p;
  const chain = arr(r.parent_run_ids);
  return str(chain[chain.length - 1]);
};

const traceOf = (r: Json): string | undefined => str(r.trace_id) ?? (parentOf(r) === undefined ? str(r.id) : undefined);

/** A token detail from v1 (`{ cache_read: n }`) or v2 (`{ raw: { cache_read: n } }`). */
function detail(d: unknown, keys: readonly string[]): number | undefined {
  const o = obj(d);
  const raw = obj(o.raw);
  for (const k of keys) {
    const n = num(o[k]) ?? num(raw[k]);
    if (n !== undefined) return n;
  }
  return undefined;
}

function modelOf(r: Json): { model?: string; provider?: string } {
  const extra = obj(r.extra);
  const meta = { ...obj(extra.metadata), ...obj(r.metadata) };
  const params = obj(extra.invocation_params);
  return {
    model: str(meta.ls_model_name) ?? str(params.model) ?? str(params.model_name) ?? str(r.name),
    provider: str(meta.ls_provider),
  };
}

/** A serialized LangChain message (`{ lc, kwargs }`) as its content and tool call id. */
function lcMessage(v: unknown): { content: unknown; callId?: string } | undefined {
  const o = obj(v);
  const kwargs = obj(o.kwargs);
  if (o.lc === undefined || !("content" in kwargs)) return undefined;
  return { content: ioValue(kwargs.content), callId: str(kwargs.tool_call_id) };
}

/** A tool run's arguments: LangChain tools log `{ input: <args> }`; anything else is the arguments object. */
function toolArgs(inputs: unknown): unknown {
  const o = obj(inputs);
  const keys = Object.keys(o);
  return keys.length === 1 && keys[0] === "input" ? ioValue(o.input) : inputs;
}

/** A tool run's result: `{ output: x }` reads `x`, and a ToolMessage reads its content. */
function toolResult(outputs: unknown): { result: unknown; callId?: string } {
  const o = obj(outputs);
  const keys = Object.keys(o);
  const v = keys.length === 1 && keys[0] === "output" ? ioValue(o.output) : outputs;
  const msg = lcMessage(v);
  return msg ? { result: msg.content, callId: msg.callId } : { result: v };
}

function spanOf(r: Json): SpanRecord | undefined {
  const id = str(r.id);
  const traceId = traceOf(r);
  if (id === undefined || traceId === undefined) return undefined;
  const type = (str(r.run_type) ?? "").toLowerCase();
  const startMs = parseTimestamp(r.start_time) ?? 0;
  const endMs = parseTimestamp(r.end_time) ?? startMs;
  const name = str(r.name) ?? type;
  let attributes: Json = {};
  if (type === "llm") {
    const cacheRead = detail(r.prompt_token_details, ["cache_read"]);
    const cacheWrite = detail(r.prompt_token_details, ["cache_creation", "cache_write"]);
    attributes = modelAttributes({
      ...modelOf(r),
      input: num(r.prompt_tokens),
      output: num(r.completion_tokens),
      cacheRead,
      cacheWrite,
      reasoning: detail(r.completion_token_details, ["reasoning"]),
      costUsd: num(r.total_cost),
    });
  } else if (type === "tool") {
    const { result, callId } = toolResult(r.outputs);
    attributes = toolAttributes(name, toolArgs(r.inputs), r.outputs === undefined ? undefined : result, callId);
  }
  const message = str(r.error);
  const failed = (message !== undefined && message !== "") || str(r.status)?.toLowerCase() === "error";
  const parent = parentOf(r);
  return {
    spanId: id,
    traceId,
    ...(parent ? { parentId: parent } : {}),
    name,
    attributes,
    startMs,
    endMs,
    ...(failed ? { error: { message: message ?? "" } } : {}),
  };
}

/** LangSmith runs to imported traces, one per trace id in first-seen order. */
export function langsmithTraces(doc: unknown): ImportedTrace[] {
  const runs = collect(doc);
  const spans = runs.map(spanOf).filter((s): s is SpanRecord => s !== undefined);
  const rootRuns = rootsOf(
    runs.filter((r) => str(r.id) !== undefined && traceOf(r) !== undefined),
    (r) => traceOf(r) as string,
    (r) => parentOf(r) === undefined,
    (r) => parseTimestamp(r.start_time) ?? 0,
  );
  const roots = new Map<string, TraceRoot>();
  for (const [traceId, r] of rootRuns) {
    const startMs = parseTimestamp(r.start_time) ?? 0;
    roots.set(traceId, { input: r.inputs, output: r.outputs, startMs, endMs: parseTimestamp(r.end_time) ?? startMs });
  }
  return tracesFromSpans("langsmith", spans, roots);
}
