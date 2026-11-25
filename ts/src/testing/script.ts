/**
 * Scripted model fakes (DESIGN 12, normative semantics in spec/testing/usage.md). One neutral script of model turns
 * becomes a model client for any stack through a target: `.anthropic()`, `.openai()`, `.aiSdk()`,
 * `.openaiAgents()`, `.langgraph()`, `.claudeAgentSdk()`.
 */
import { stableJson } from "@viewportai/core";
import { emitCaptured, modelCallEvent } from "../capture/index.js";
import { ViewportEvalsError } from "../errors.js";

/** Token counts for a scripted turn. Any field given replaces the computed default. */
export interface ScriptUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

export interface ScriptedCall {
  name: string;
  /** Parsed arguments. */
  args: Record<string, unknown>;
  id?: string;
  /** Raw arguments text that is not valid JSON (`toolError`). */
  raw?: string;
}

/** One model turn: text, tool calls, or both. */
export interface ModelTurn {
  readonly kind: "turn";
  readonly text?: string;
  readonly calls: readonly ScriptedCall[];
  readonly usage?: ScriptUsage;
}

/** A turn served only when `test(request)` holds; otherwise skipped. */
export interface WhenStep {
  readonly kind: "when";
  readonly test: (request: ScriptRequest) => boolean;
  readonly step: ModelTurn;
}

export type ScriptStep = ModelTurn | WhenStep;

/** What a target saw, normalized across stacks, for `when` tests and for inspection afterwards. */
export interface ScriptRequest {
  /** The conversation as the stack sent it (provider or framework message shapes). */
  messages: unknown[];
  /** Names of the tools offered. */
  tools: string[];
  model?: string;
  /** The untouched request. */
  raw: unknown;
}

/** A served turn with ids and usage resolved. */
export interface ResolvedTurn {
  /** 1-based. */
  index: number;
  responseId: string;
  model: string;
  text: string;
  calls: Array<Required<Pick<ScriptedCall, "id" | "name" | "args">> & { raw?: string }>;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens?: number; cache_write_tokens?: number };
  finishReason: "tool_calls" | "stop";
}

export interface ScriptOptions {
  /** Model name reported by the fake. Default `fake-model`. */
  model?: string;
}

const turnOf = (fields: { text?: string; calls?: ScriptedCall[]; usage?: ScriptUsage | undefined }): ModelTurn => ({
  kind: "turn",
  calls: fields.calls ?? [],
  ...(fields.text !== undefined ? { text: fields.text } : {}),
  ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
});

/** A model turn that calls one tool. */
export function toolCall(
  name: string,
  args: Record<string, unknown> = {},
  options: { id?: string; usage?: ScriptUsage } = {},
): ModelTurn {
  return turnOf({ calls: [{ name, args, ...(options.id ? { id: options.id } : {}) }], usage: options.usage });
}

/**
 * A model turn that calls `name` with arguments that are not valid JSON, so the framework rejects the call before
 * running the tool (an `invalid_tool_call`).
 */
export function toolError(name: string, raw = "{", options: { id?: string; usage?: ScriptUsage } = {}): ModelTurn {
  return turnOf({ calls: [{ name, args: {}, raw, ...(options.id ? { id: options.id } : {}) }], usage: options.usage });
}

/** A model turn that answers with text and stops. */
export function reply(text: string, options: { usage?: ScriptUsage } = {}): ModelTurn {
  return turnOf({ text, usage: options.usage });
}

/** Merge several steps into one model turn (parallel tool calls, or text plus calls). */
export function turn(...parts: Array<ModelTurn | { usage?: ScriptUsage }>): ModelTurn {
  const steps = parts.filter((p): p is ModelTurn => (p as ModelTurn).kind === "turn");
  const last = parts[parts.length - 1];
  const options = last && (last as ModelTurn).kind !== "turn" ? (last as { usage?: ScriptUsage }) : undefined;
  const texts = steps.map((s) => s.text).filter((t): t is string => t !== undefined);
  return turnOf({
    calls: steps.flatMap((s) => s.calls),
    ...(texts.length ? { text: texts.join("") } : {}),
    usage: options?.usage,
  });
}

/** Serve `step` only when `test(request)` is true; otherwise skip it and try the next step. */
export function when(test: (request: ScriptRequest) => boolean, step: ModelTurn): WhenStep {
  return { kind: "when", test, step };
}

const codePoints = (s: string): number => [...s].length;

/** The output-token estimate from spec/testing/usage.md. */
export function estimateOutputTokens(t: ModelTurn): number {
  const body = { calls: t.calls.map((c) => ({ args: c.raw ?? c.args, name: c.name })), text: t.text ?? "" };
  return Math.max(1, Math.ceil(codePoints(stableJson(body)) / 4));
}

/**
 * A script of model turns. Build one with `script(...)`, hand a target to your stack, run, then
 * `assertConsumed()`.
 */
export class Script {
  readonly model: string;
  /** Every request a target received, in order. */
  readonly requests: ScriptRequest[] = [];
  /** Every turn served, in order. */
  readonly served: ResolvedTurn[] = [];
  private readonly steps: ScriptStep[];
  private cursor = 0;
  private outputSoFar = 0;

  constructor(steps: readonly ScriptStep[], options: ScriptOptions = {}) {
    this.steps = [...steps];
    this.model = options.model ?? "fake-model";
  }

  /** Steps not yet consumed. */
  get remaining(): number {
    return this.steps.length - this.cursor;
  }

  /**
   * Serve the next turn for `request`. Targets call this; you rarely need to. Emits a `model_call` event into the
   * ambient sink. Throws `evals.script_exhausted` past the end.
   */
  next(request: ScriptRequest): ResolvedTurn {
    this.requests.push(request);
    while (this.cursor < this.steps.length) {
      const step = this.steps[this.cursor++] as ScriptStep;
      if (step.kind === "when" && !step.test(request)) continue;
      const resolved = this.resolve(step.kind === "when" ? step.step : step);
      this.served.push(resolved);
      emitCaptured(
        modelCallEvent({
          model: resolved.model,
          provider: "fake",
          response_id: resolved.responseId,
          usage: resolved.usage,
          finish_reason: resolved.finishReason,
        }),
        "spans",
      );
      return resolved;
    }
    const last = request.messages[request.messages.length - 1];
    throw new ViewportEvalsError(
      "evals.script_exhausted",
      `script exhausted: request #${this.requests.length} has no scripted turn (${this.steps.length} scripted). Last message: ${stableJson(last ?? null).slice(0, 200)}`,
    );
  }

  /** Throws `evals.script_exhausted` when steps are left unconsumed. */
  assertConsumed(): void {
    if (this.remaining > 0) {
      throw new ViewportEvalsError("evals.script_exhausted", `script has ${this.remaining} unconsumed turn(s)`);
    }
  }

  private resolve(t: ModelTurn): ResolvedTurn {
    const index = this.served.length + 1;
    const output = t.usage?.output_tokens ?? estimateOutputTokens(t);
    const usage: ResolvedTurn["usage"] = {
      input_tokens: t.usage?.input_tokens ?? 100 + this.outputSoFar,
      output_tokens: output,
    };
    if (t.usage?.cache_read_tokens !== undefined) usage.cache_read_tokens = t.usage.cache_read_tokens;
    if (t.usage?.cache_write_tokens !== undefined) usage.cache_write_tokens = t.usage.cache_write_tokens;
    this.outputSoFar += output;
    return {
      index,
      responseId: `fake_${index}`,
      model: this.model,
      text: t.text ?? "",
      calls: t.calls.map((c, k) => ({
        id: c.id ?? `call_${index}_${k + 1}`,
        name: c.name,
        args: c.args,
        ...(c.raw !== undefined ? { raw: c.raw } : {}),
      })),
      usage,
      finishReason: t.calls.length ? "tool_calls" : "stop",
    };
  }
}
