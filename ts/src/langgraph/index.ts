/**
 * Capture for LangGraph and LangChain JS (`@langchain/langgraph`, `@langchain/core`).
 *
 * Installed automatically by `trace()`: a callback handler attached to every run through LangChain's
 * `registerConfigureHook`, enabled by the `VIEWPORT_EVALS_LANGCHAIN` environment variable (set to `"true"` by
 * `autoInstrument()`; set it to `"false"` to opt out). The handler awaits its own callbacks, so events are in the
 * trajectory when `trace()` returns, and it emits only inside a `trace()` scope.
 *
 * | callback                                   | event                                                         |
 * |--------------------------------------------|---------------------------------------------------------------|
 * | graph and subgraph runs (`handleChain*`)   | `agent` (the graph's name), parent of what ran inside it      |
 * | `handleChatModelStart` + `handleLLMEnd`    | `model_call` with `usage_metadata` (cache reads and writes)   |
 * | `invalid_tool_calls` on the model's answer | `tool_call` with error `invalid_tool_call`                    |
 * | `handleToolStart` + `handleToolEnd/Error`  | `tool_call` (a `ToolMessage` with `status: "error"` fails it) |
 *
 * Pass `viewportCallbacks()` in `config.callbacks` to capture without the global hook.
 */
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { getContextVariable, registerConfigureHook, setContextVariable } from "@langchain/core/context";
import type { Event, Usage } from "@viewportai/core";
import {
  type CaptureOptions,
  compact,
  emitCaptured,
  isRecord,
  modelCallEvent,
  parseArgs,
  startTimer,
  type Timer,
  toolCallEvent,
  usageOf,
} from "../capture/index.js";

export type { CaptureOptions } from "../capture/index.js";

type Json = Record<string, unknown>;

export const ENV_VAR = "VIEWPORT_EVALS_LANGCHAIN";

/** LangChain `usage_metadata` (input already includes cache) to core Usage. */
export function langchainUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  const i = isRecord(u.input_token_details) ? u.input_token_details : {};
  const o = isRecord(u.output_token_details) ? u.output_token_details : {};
  return usageOf({
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: i.cache_read,
    cacheWrite: i.cache_creation,
    reasoning: o.reasoning,
  });
}

interface RunInfo {
  parent?: string;
  /** Set for runs that are emitted as `agent` events. */
  agent?: string;
  timer: Timer;
  model?: string;
  provider?: string;
  tool?: { name: string; callId?: string; args: unknown };
}

const lastId = (s: unknown): string | undefined => {
  const id = isRecord(s) && Array.isArray(s.id) ? s.id : [];
  return id.length ? String(id[id.length - 1]) : undefined;
};

const GRAPH_CLASSES = new Set(["CompiledStateGraph", "CompiledGraph", "Pregel"]);

/** The callback handler. One instance can serve many concurrent runs. */
export class ViewportCallbackHandler extends BaseCallbackHandler {
  name = "viewport_evals";
  override awaitHandlers = true;
  private readonly runs = new Map<string, RunInfo>();

  constructor(private readonly options: CaptureOptions = {}) {
    super();
  }

  private emit(e: Event): void {
    emitCaptured(e, "framework", this.options);
  }

  /** The nearest enclosing graph run, as an event id. */
  private parentOf(parent: string | undefined): string | undefined {
    for (let id = parent, hops = 0; id && hops < 1000; hops++) {
      const run = this.runs.get(id);
      if (!run) return undefined;
      if (run.agent !== undefined) return `lc_${id}`;
      id = run.parent;
    }
    return undefined;
  }

  // The order LangChain calls this with at runtime (callbacks/manager.js), which is what BaseTracer declares.
  override handleChainStart(
    chain: unknown,
    _inputs: unknown,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    metadata?: Record<string, unknown>,
    _runType?: string,
    runName?: string,
  ): void {
    const cls = lastId(chain);
    const isGraph =
      (cls !== undefined && GRAPH_CLASSES.has(cls)) || (parentRunId === undefined && !metadata?.langgraph_node);
    this.runs.set(runId, {
      ...(parentRunId ? { parent: parentRunId } : {}),
      ...(isGraph ? { agent: runName ?? cls ?? "graph" } : {}),
      timer: startTimer(),
    });
  }

  private endChain(runId: string, error?: unknown): void {
    const run = this.runs.get(runId);
    if (run?.agent !== undefined) {
      this.emit(
        compact({
          type: "agent",
          id: `lc_${runId}`,
          parent_id: this.parentOf(run.parent),
          name: run.agent,
          started_at: run.timer.startedAt,
          latency_ms: run.timer.elapsed(),
          error: error === undefined ? undefined : errorInfo(error),
        }) as unknown as Event,
      );
    }
    this.runs.delete(runId);
  }

  override handleChainEnd(_outputs: unknown, runId: string): void {
    this.endChain(runId);
  }

  override handleChainError(err: unknown, runId: string): void {
    this.endChain(runId, err);
  }

  override handleChatModelStart(
    llm: unknown,
    _messages: unknown,
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): void {
    const params = isRecord(extraParams?.invocation_params) ? extraParams.invocation_params : {};
    const model = metadata?.ls_model_name ?? params.model ?? params.model_name ?? lastId(llm);
    this.runs.set(runId, {
      ...(parentRunId ? { parent: parentRunId } : {}),
      timer: startTimer(),
      ...(model !== undefined ? { model: String(model) } : {}),
      ...(metadata?.ls_provider !== undefined ? { provider: String(metadata.ls_provider) } : {}),
    });
  }

  override handleLLMStart(
    llm: unknown,
    _prompts: string[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
  ): void {
    this.handleChatModelStart(llm, [], runId, parentRunId, extraParams);
  }

  override handleLLMEnd(result: unknown, runId: string): void {
    const output = isRecord(result) ? result : {};
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    const gen = (output.generations as unknown[][] | undefined)?.[0]?.[0];
    const message = isRecord(gen) && isRecord(gen.message) ? gen.message : {};
    const meta = isRecord(message.response_metadata) ? message.response_metadata : {};
    const llmOutput = isRecord(output.llmOutput) ? output.llmOutput : {};
    const usage =
      langchainUsage(message.usage_metadata) ??
      (isRecord(llmOutput.tokenUsage)
        ? usageOf({ input: llmOutput.tokenUsage.promptTokens, output: llmOutput.tokenUsage.completionTokens })
        : undefined);
    const finish = meta.finish_reason ?? meta.stop_reason;
    const parent = this.parentOf(run?.parent);
    const e = modelCallEvent({
      id: `lc_${runId}`,
      model: String(meta.model_name ?? meta.model ?? run?.model ?? "unknown"),
      ...(run?.provider ? { provider: run.provider } : {}),
      ...(typeof message.id === "string" ? { response_id: message.id } : {}),
      ...(usage ? { usage } : {}),
      ...(typeof finish === "string" ? { finish_reason: finish } : {}),
      ...(run ? { timer: run.timer } : {}),
    });
    this.emit({ ...e, ...(parent ? { parent_id: parent } : {}) });
    for (const bad of (message.invalid_tool_calls as unknown[] | undefined) ?? []) {
      if (!isRecord(bad)) continue;
      this.emit({
        ...toolCallEvent({
          tool_name: String(bad.name ?? "unknown"),
          ...compact({ call_id: typeof bad.id === "string" ? bad.id : undefined, parent_id: parent }),
          args: parseArgs(bad.args),
          error: { type: "invalid_tool_call", message: String(bad.error ?? "invalid tool call") },
        }),
      });
    }
  }

  override handleLLMError(err: unknown, runId: string): void {
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    const parent = this.parentOf(run?.parent);
    const e = modelCallEvent({
      id: `lc_${runId}`,
      model: run?.model ?? "unknown",
      ...(run?.provider ? { provider: run.provider } : {}),
      ...(run ? { timer: run.timer } : {}),
      error: err,
    });
    this.emit({ ...e, ...(parent ? { parent_id: parent } : {}) });
  }

  override handleToolStart(
    tool: unknown,
    input: string,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): void {
    this.runs.set(runId, {
      ...(parentRunId ? { parent: parentRunId } : {}),
      timer: startTimer(),
      tool: {
        name: runName ?? (isRecord(tool) && typeof tool.name === "string" ? tool.name : (lastId(tool) ?? "unknown")),
        ...(toolCallId ? { callId: toolCallId } : {}),
        args: parseArgs(input),
      },
    });
  }

  private endTool(runId: string, outcome: { result?: unknown; error?: { type: string; message: string } }): void {
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    if (!run?.tool) return;
    this.emit(
      toolCallEvent(
        compact({
          id: `lc_${runId}`,
          parent_id: this.parentOf(run.parent),
          tool_name: run.tool.name,
          call_id: run.tool.callId,
          args: run.tool.args,
          ...outcome,
          started_at: run.timer.startedAt,
          latency_ms: run.timer.elapsed(),
        }),
      ),
    );
  }

  override handleToolEnd(output: unknown, runId: string): void {
    // A ToolMessage (or a Command carrying one) with status "error" is a failed call.
    const message =
      isRecord(output) && (output.status !== undefined || output.tool_call_id !== undefined) ? output : undefined;
    if (message?.status === "error") {
      return this.endTool(runId, { error: { type: "ToolError", message: textContent(message.content) } });
    }
    this.endTool(runId, { result: message ? parseArgs(textContent(message.content)) : toJson(output) });
  }

  override handleToolError(err: unknown, runId: string): void {
    this.endTool(runId, { error: errorInfo(err) });
  }
}

const errorInfo = (e: unknown): { type: string; message: string } =>
  e instanceof Error ? { type: e.name || "Error", message: e.message } : { type: "Error", message: String(e) };

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : JSON.stringify(b))).join("");
  }
  return JSON.stringify(content ?? null);
}

function toJson(v: unknown): unknown {
  if (v === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(v)) as unknown;
  } catch {
    return String(v);
  }
}

/** A handler for `config.callbacks`, for capture without the global hook. */
export const viewportCallbacks = (options: CaptureOptions = {}): ViewportCallbackHandler =>
  new ViewportCallbackHandler(options);

const INSTALLED = Symbol.for("viewportai.evals.langgraph.hook");

/** Attach the handler in the current LangChain context. Idempotent across inherited and duplicate scopes. */
export function autoInstrument(): void {
  if (getContextVariable<boolean>(INSTALLED)) return;
  registerConfigureHook({ handlerClass: ViewportCallbackHandler, envVar: ENV_VAR, inheritable: true });
  if (process.env[ENV_VAR] === undefined) process.env[ENV_VAR] = "true";
  setContextVariable(INSTALLED, true);
}

// LangChain stores configure hooks in AsyncLocalStorage, not a process-global registry. Registration during a
// dynamic import may not reach the awaiting caller (notably on Node 24); trace enters it beside the agent call.
export const enterTrace = autoInstrument;
