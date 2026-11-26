/**
 * Capture for the Anthropic TypeScript SDK (`@anthropic-ai/sdk`).
 *
 * ```ts
 * import Anthropic from "@anthropic-ai/sdk";
 * import { wrap } from "@viewportai/evals/anthropic";
 *
 * const client = wrap(new Anthropic());
 * ```
 *
 * `wrap` patches the client instance in place (idempotent) and returns it. It records one `model_call` per
 * `messages.create` / `beta.messages.create`, streaming or not, which also covers `messages.stream()` and helpers
 * built on `create`. The SDK's `APIPromise` is kept, so `.withResponse()` and `.asResponse()` still work. Tool calls
 * are recorded when their `tool_result` comes back in the next request (with `is_error` as the failure flag).
 *
 * Usage is normalized to FOUNDATIONS 2.3: `input_tokens` includes cache reads and writes.
 */
import type { SinkLike, Usage } from "@viewportai/core";
import {
  type CaptureOptions,
  emitCaptured,
  isRecord,
  modelCallEvent,
  observeStream,
  patchOnce,
  startTimer,
  type Timer,
  ToolCallPairing,
  textOf,
  usageOf,
} from "../capture/index.js";
import { registerClientHost } from "../replay/context.js";

export interface WrapOptions {
  /** Deliver events here instead of the ambient `trace()` scope. */
  sink?: SinkLike;
}

type Fn = (...args: unknown[]) => unknown;
interface Unwrappable {
  _thenUnwrap(transform: (data: unknown) => unknown): unknown;
  responsePromise?: Promise<unknown>;
}

/** The shape of a final Anthropic `Message` that capture reads. */
interface MessageLike {
  id?: string;
  model?: string;
  stop_reason?: string | null;
  content?: Array<{ type: string; id?: string; name?: string; input?: unknown; text?: string }>;
  usage?: Record<string, unknown> | null;
}

/** Anthropic usage (input excludes cache) to core Usage (input includes cache). */
export function anthropicUsage(u: Record<string, unknown> | null | undefined): Usage | undefined {
  if (!u) return undefined;
  const details = isRecord(u.output_tokens_details) ? u.output_tokens_details : {};
  return usageOf({
    uncachedInput: u.input_tokens,
    output: u.output_tokens,
    cacheRead: u.cache_read_input_tokens,
    cacheWrite: u.cache_creation_input_tokens,
    reasoning: details.thinking_tokens ?? details.reasoning_tokens,
  });
}

/** Rebuilds the final message from a raw `messages.create({ stream: true })` event stream. */
export class StreamAccumulator {
  readonly message: MessageLike = { content: [] };
  private readonly json = new Map<number, string>();

  add(event: unknown): void {
    if (!isRecord(event)) return;
    const content = this.message.content as NonNullable<MessageLike["content"]>;
    switch (event.type) {
      case "message_start": {
        const m = (event.message ?? {}) as MessageLike;
        Object.assign(this.message, { id: m.id, model: m.model, usage: { ...(m.usage ?? {}) } });
        break;
      }
      case "content_block_start": {
        const block = { ...((event.content_block ?? {}) as Record<string, unknown>) };
        content[event.index as number] = block as NonNullable<MessageLike["content"]>[number];
        break;
      }
      case "content_block_delta": {
        const i = event.index as number;
        const d = (event.delta ?? {}) as Record<string, unknown>;
        const block = content[i];
        if (d.type === "input_json_delta") this.json.set(i, (this.json.get(i) ?? "") + String(d.partial_json ?? ""));
        else if (d.type === "text_delta" && block) block.text = (block.text ?? "") + String(d.text ?? "");
        break;
      }
      case "content_block_stop": {
        const i = event.index as number;
        const block = content[i];
        const raw = this.json.get(i);
        if (block && raw !== undefined) block.input = raw.trim() === "" ? {} : safeParse(raw);
        break;
      }
      case "message_delta": {
        const d = (event.delta ?? {}) as Record<string, unknown>;
        if (d.stop_reason !== undefined) this.message.stop_reason = d.stop_reason as string | null;
        if (isRecord(event.usage)) {
          const usage = (this.message.usage ??= {});
          for (const [k, v] of Object.entries(event.usage)) if (v !== null && v !== undefined) usage[k] = v;
        }
        break;
      }
    }
  }
}

/** A tool error's message: the text the caller sent back. */
const errorText = (content: unknown): string => {
  const v = textOf(content);
  return typeof v === "string" ? v : JSON.stringify(v ?? "tool error");
};

const safeParse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

class Recorder {
  readonly pairing = new ToolCallPairing();
  constructor(private readonly options: CaptureOptions) {}

  /** Before a request: tool results in it close tool calls from the previous response. */
  request(params: unknown): void {
    if (!isRecord(params) || !Array.isArray(params.messages)) return;
    for (const m of params.messages) {
      if (!isRecord(m) || m.role !== "user" || !Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (!isRecord(b) || b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const outcome = b.is_error === true ? { error: errorText(b.content) } : { result: textOf(b.content) };
        const e = this.pairing.resolved(b.tool_use_id, outcome);
        if (e) emitCaptured(e, "client", this.options);
      }
    }
  }

  response(params: unknown, message: MessageLike, timer: Timer): void {
    const model = message.model ?? (isRecord(params) ? String(params.model ?? "unknown") : "unknown");
    emitCaptured(
      modelCallEvent({
        model,
        provider: "anthropic",
        ...(message.id ? { response_id: message.id } : {}),
        ...(message.stop_reason ? { finish_reason: message.stop_reason } : {}),
        ...(anthropicUsage(message.usage) ? { usage: anthropicUsage(message.usage) } : {}),
        timer,
      }),
      "client",
      this.options,
    );
    for (const b of message.content ?? []) {
      if (b?.type === "tool_use" && typeof b.id === "string") this.pairing.issued(b.id, String(b.name), b.input ?? {});
    }
  }

  failure(params: unknown, error: unknown, timer: Timer): void {
    const model = isRecord(params) ? String(params.model ?? "unknown") : "unknown";
    emitCaptured(modelCallEvent({ model, provider: "anthropic", timer, error }), "client", this.options);
  }
}

function observeMessageStream(stream: object, params: unknown, rec: Recorder, timer: Timer): void {
  const acc = new StreamAccumulator();
  observeStream(
    stream,
    (e) => acc.add(e),
    (error) => (error === undefined ? rec.response(params, acc.message, timer) : rec.failure(params, error, timer)),
  );
}

function patchCreate(resource: unknown, rec: Recorder, onCall: () => void): void {
  if (!isRecord(resource) && typeof resource !== "object") return;
  const r = resource as { create?: Fn };
  if (typeof r.create !== "function" || !patchOnce(r, "anthropic.create")) return;
  const original = r.create;
  r.create = function create(this: unknown, params: unknown, ...rest: unknown[]) {
    onCall();
    rec.request(params);
    const timer = startTimer();
    const promise = original.call(this, params, ...rest) as Unwrappable;
    if (typeof promise?._thenUnwrap !== "function") return promise;
    promise.responsePromise?.then(undefined, (err: unknown) => rec.failure(params, err, timer));
    return promise._thenUnwrap((data: unknown) => {
      if (isRecord(params) && params.stream === true && typeof data === "object" && data !== null) {
        observeMessageStream(data, params, rec, timer);
      } else if (isRecord(data)) {
        rec.response(params, data as MessageLike, timer);
      }
      return data;
    });
  };
}

/**
 * Record every model call made through this Anthropic client. Patches the instance in place and returns it, so
 * `wrap(new Anthropic())` reads naturally and wrapping twice is harmless.
 */
export function wrap<C extends object>(client: C, options: WrapOptions = {}): C {
  if (!patchOnce(client, "anthropic.client")) return client;
  const rec = new Recorder(options.sink ? { sink: options.sink } : {});
  const c = client as { messages?: unknown; beta?: { messages?: unknown }; baseURL?: unknown };
  // A client pointed at a gateway or a regional endpoint records and replays without a `replay.hosts` entry.
  const onCall = () => registerClientHost(c.baseURL);
  patchCreate(c.messages, rec, onCall);
  patchCreate(c.beta?.messages, rec, onCall);
  return client;
}
