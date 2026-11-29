/**
 * Internal helpers shared by the capture adapters: event construction with a capture source, usage normalization
 * (`input_tokens` includes cache reads and writes, as in trajectory/v1), timing from core's ambient clock, and the
 * pairing of model-issued tool calls with the results that come back in the next request.
 *
 * Not a public entry point. Every adapter emits through core's ambient sink (a no-op outside a `trace()` scope) or
 * an explicit sink.
 */
import {
  currentClock,
  currentIds,
  type ErrorInfo,
  type Event,
  emit,
  isoTimestamp,
  type ModelCallEvent,
  type SinkLike,
  type ToolCallEvent,
  toErrorInfo,
  type Usage,
} from "@viewportai/core";

export const SOURCE_ATTRIBUTE = "viewport.evals.source";
export type CaptureSource = "framework" | "client" | "spans";

export interface CaptureOptions {
  /** Deliver events here instead of the ambient `trace()` scope. */
  sink?: SinkLike;
}

/** Emit `event` tagged with its capture source, so `trace()` can dedupe layers that saw the same call. */
export function emitCaptured(event: Event, source: CaptureSource, options: CaptureOptions = {}): void {
  const attributes = {
    ...((event.attributes as Record<string, unknown> | undefined) ?? {}),
    [SOURCE_ATTRIBUTE]: source,
  };
  emit({ ...event, attributes } as Event, options.sink ? { sink: options.sink } : {});
}

/** A started timer on the ambient clock (a FakeClock in tests). */
export interface Timer {
  readonly startedAt: string;
  elapsed(): number;
}

export function startTimer(): Timer {
  const clock = currentClock();
  const t0 = clock.now();
  return { startedAt: isoTimestamp(t0), elapsed: () => Math.round((clock.now() - t0) * 1000) / 1000 };
}

export const nextEventId = (): string => currentIds().next("evt");

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Drop undefined fields so events stay minimal and byte-stable. */
export function compact<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/**
 * Usage from parts. `uncachedInput` excludes cache reads and writes (Anthropic style); `input` includes them (OpenAI,
 * OTel style). Exactly one of the two should be given.
 */
export function usageOf(parts: {
  input?: unknown;
  uncachedInput?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  reasoning?: unknown;
  costUsd?: unknown;
}): Usage | undefined {
  const cacheRead = num(parts.cacheRead);
  const cacheWrite = num(parts.cacheWrite);
  const uncached = num(parts.uncachedInput);
  const input =
    num(parts.input) ?? (uncached === undefined ? undefined : uncached + (cacheRead ?? 0) + (cacheWrite ?? 0));
  const usage = compact({
    input_tokens: input,
    output_tokens: num(parts.output),
    cache_read_tokens: cacheRead || undefined,
    cache_write_tokens: cacheWrite || undefined,
    reasoning_tokens: num(parts.reasoning) || undefined,
    cost_usd: num(parts.costUsd),
  }) as Usage;
  return Object.keys(usage).length ? usage : undefined;
}

/** A model_call event with only the fields that are known. */
export function modelCallEvent(fields: {
  model: string;
  provider?: string;
  response_id?: string;
  usage?: Usage;
  finish_reason?: string;
  timer?: Timer;
  error?: unknown;
  id?: string;
}): ModelCallEvent {
  const e = compact({
    type: "model_call" as const,
    id: fields.id,
    model: fields.model,
    provider: fields.provider,
    response_id: fields.response_id,
    usage: fields.usage,
    finish_reason: fields.finish_reason,
    started_at: fields.timer?.startedAt,
    latency_ms: fields.timer?.elapsed(),
    error: fields.error === undefined ? undefined : toErrorInfo(fields.error),
  });
  return e as ModelCallEvent;
}

export function toolCallEvent(fields: {
  tool_name: string;
  call_id?: string;
  args?: unknown;
  result?: unknown;
  error?: ErrorInfo;
  started_at?: string;
  latency_ms?: number;
  id?: string;
  parent_id?: string;
}): ToolCallEvent {
  return compact({ type: "tool_call" as const, ...fields }) as ToolCallEvent;
}

/** Parse a JSON string; on failure return the raw string (tool arguments as the model wrote them). */
export function parseArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Pairs tool calls a model issued with the results the caller sends back in its next request. Client wrappers see
 * only the HTTP conversation, so a tool call is emitted when its result arrives (or never, if the run ends first).
 */
export class ToolCallPairing {
  private readonly pending = new Map<string, { name: string; args: unknown; at: number }>();

  /** The model asked for a tool call. */
  issued(callId: string, name: string, args: unknown): void {
    this.pending.set(callId, { name, args, at: currentClock().now() });
  }

  /** A result for `callId` arrived. Returns the tool_call event, or undefined if the call was not seen. */
  resolved(callId: string, outcome: { result?: unknown; error?: string }): ToolCallEvent | undefined {
    const p = this.pending.get(callId);
    if (!p) return undefined;
    this.pending.delete(callId);
    return toolCallEvent({
      tool_name: p.name,
      call_id: callId,
      args: p.args,
      ...(outcome.error !== undefined
        ? { error: { type: "ToolError", message: outcome.error } }
        : { result: outcome.result }),
      started_at: isoTimestamp(p.at),
      latency_ms: Math.round((currentClock().now() - p.at) * 1000) / 1000,
    });
  }
}

/** Mark an object as patched exactly once, across duplicate copies of this package. */
export function patchOnce(target: object, key: string): boolean {
  const sym = Symbol.for(`viewportai.evals.patched.${key}`);
  if ((target as Record<symbol, unknown>)[sym]) return false;
  Object.defineProperty(target, sym, { value: true, enumerable: false });
  return true;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Text of a tool_result payload (string, or an array of text blocks). */
export function textOf(content: unknown): unknown {
  if (Array.isArray(content)) {
    const texts = content.filter((b) => isRecord(b) && b.type === "text").map((b) => (b as { text: string }).text);
    if (texts.length === content.length) return parseArgs(texts.join(""));
    return content;
  }
  return parseArgs(content);
}

/**
 * Observe an SDK stream without consuming it: an own `Symbol.asyncIterator` shadows the prototype's, so every reader
 * (direct iteration, `tee()`, `toReadableStream()`, SDK helpers) passes through. `onEnd` runs once, on completion,
 * early exit or error.
 */
export function observeStream(stream: object, onEvent: (e: unknown) => void, onEnd: (error?: unknown) => void): void {
  const s = stream as { [Symbol.asyncIterator]: () => AsyncIterator<unknown> };
  const original = s[Symbol.asyncIterator];
  if (typeof original !== "function") return;
  Object.defineProperty(stream, Symbol.asyncIterator, {
    configurable: true,
    value: () => {
      const it = original.call(stream);
      let ended = false;
      const end = (error?: unknown) => {
        if (ended) return;
        ended = true;
        onEnd(error);
      };
      return {
        async next() {
          try {
            const r = await it.next();
            if (r.done) end();
            else onEvent(r.value);
            return r;
          } catch (err) {
            end(err);
            throw err;
          }
        },
        async return(value?: unknown) {
          end();
          return it.return ? it.return(value) : { done: true as const, value };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      } as AsyncIterator<unknown> & AsyncIterable<unknown>;
    },
  });
}
