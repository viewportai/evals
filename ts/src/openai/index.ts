/**
 * Capture for the OpenAI TypeScript SDK (`openai`).
 *
 * ```ts
 * import OpenAI from "openai";
 * import { wrap } from "@viewportai/evals/openai";
 *
 * const client = wrap(new OpenAI());
 * ```
 *
 * `wrap` patches the client instance in place (idempotent) and returns it. Inside a replay session it registers the
 * client's `baseURL` host, so a client pointed at a gateway (OpenRouter, LiteLLM, Azure) records and replays. It records one `model_call` per
 * `chat.completions.create` and `responses.create`, streaming or not, which also covers `.parse()`, `.stream()` and
 * `runTools()` (they call `create` on the same instance). The SDK's `APIPromise` is kept, so `.withResponse()`
 * works. Tool calls are recorded when their output comes back in the next request (`role: "tool"` messages, or
 * `function_call_output` input items).
 *
 * Streaming Chat Completions only report usage with `stream_options: { include_usage: true }`. The wrapper never
 * changes your request: without it, the model call is recorded without usage and a one-time process warning says so.
 */
import type { SinkLike, Usage } from "@viewportai/core";
import {
  type CaptureOptions,
  emitCaptured,
  isRecord,
  modelCallEvent,
  observeStream,
  parseArgs,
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
type Json = Record<string, unknown>;
interface Unwrappable {
  _thenUnwrap(transform: (data: unknown) => unknown): unknown;
  responsePromise?: Promise<unknown>;
}

const obj = (v: unknown): Json => (isRecord(v) ? v : {});

/** Chat Completions usage to core Usage (`prompt_tokens` already includes cached tokens). */
export function chatUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  return usageOf({
    input: u.prompt_tokens,
    output: u.completion_tokens,
    cacheRead: obj(u.prompt_tokens_details).cached_tokens,
    reasoning: obj(u.completion_tokens_details).reasoning_tokens,
  });
}

/** Responses API usage to core Usage. */
export function responsesUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  return usageOf({
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: obj(u.input_tokens_details).cached_tokens,
    reasoning: obj(u.output_tokens_details).reasoning_tokens,
  });
}

interface Outcome {
  model: string;
  id?: string;
  finish?: string;
  usage?: Usage | undefined;
  calls: Array<{ id: string; name: string; args: unknown }>;
}

function chatOutcome(c: Json, params: Json): Outcome {
  const choice = obj((c.choices as unknown[] | undefined)?.[0]);
  const message = obj(choice.message);
  const calls = ((message.tool_calls as unknown[] | undefined) ?? []).map((t) => {
    const fn = obj(obj(t).function);
    return { id: String(obj(t).id), name: String(fn.name), args: parseArgs(fn.arguments) };
  });
  return {
    model: String(c.model ?? params.model ?? "unknown"),
    ...(typeof c.id === "string" ? { id: c.id } : {}),
    ...(typeof choice.finish_reason === "string" ? { finish: choice.finish_reason } : {}),
    usage: chatUsage(c.usage),
    calls,
  };
}

function responseOutcome(r: Json, params: Json): Outcome {
  const calls = ((r.output as unknown[] | undefined) ?? [])
    .map(obj)
    .filter((o) => o.type === "function_call")
    .map((o) => ({ id: String(o.call_id), name: String(o.name), args: parseArgs(o.arguments) }));
  const incomplete = obj(r.incomplete_details).reason;
  return {
    model: String(r.model ?? params.model ?? "unknown"),
    ...(typeof r.id === "string" ? { id: r.id } : {}),
    finish: typeof incomplete === "string" ? incomplete : calls.length ? "tool_calls" : String(r.status ?? "completed"),
    usage: responsesUsage(r.usage),
    calls,
  };
}

/** Rebuilds a chat completion from `chat.completion.chunk` events. */
export class ChatStreamAccumulator {
  private readonly c: Json = {};
  private readonly calls: Array<{ id?: string; name?: string; arguments: string }> = [];
  private text = "";
  private finish: string | undefined;

  add(chunk: unknown): void {
    if (!isRecord(chunk)) return;
    if (typeof chunk.id === "string") this.c.id = chunk.id;
    if (typeof chunk.model === "string") this.c.model = chunk.model;
    if (isRecord(chunk.usage)) this.c.usage = chunk.usage;
    const choice = obj((chunk.choices as unknown[] | undefined)?.[0]);
    const delta = obj(choice.delta);
    if (typeof delta.content === "string") this.text += delta.content;
    for (const t of (delta.tool_calls as unknown[] | undefined) ?? []) {
      const i = Number(obj(t).index ?? 0);
      const slot = (this.calls[i] ??= { arguments: "" });
      const fn = obj(obj(t).function);
      if (typeof obj(t).id === "string") slot.id = obj(t).id as string;
      if (typeof fn.name === "string") slot.name = fn.name;
      if (typeof fn.arguments === "string") slot.arguments += fn.arguments;
    }
    if (typeof choice.finish_reason === "string") this.finish = choice.finish_reason;
  }

  completion(): Json {
    const tool_calls = this.calls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: c.arguments },
    }));
    return {
      ...this.c,
      choices: [
        { index: 0, finish_reason: this.finish, message: { role: "assistant", content: this.text, tool_calls } },
      ],
    };
  }

  get hasUsage(): boolean {
    return this.c.usage !== undefined;
  }
}

let warnedStreamUsage = false;
function warnStreamUsage(): void {
  if (warnedStreamUsage) return;
  warnedStreamUsage = true;
  process.emitWarning(
    "viewport-evals: a streaming chat completion without stream_options.include_usage was recorded without token usage; budgets on it will fail",
    { code: "VIEWPORT_EVALS_STREAM_USAGE" },
  );
}

class Recorder {
  readonly pairing = new ToolCallPairing();
  constructor(private readonly options: CaptureOptions) {}

  private close(callId: unknown, outcome: { result?: unknown; error?: string }): void {
    if (typeof callId !== "string") return;
    const e = this.pairing.resolved(callId, outcome);
    if (e) emitCaptured(e, "client", this.options);
  }

  chatRequest(params: Json): void {
    for (const m of (params.messages as unknown[] | undefined) ?? []) {
      const msg = obj(m);
      if (msg.role === "tool") this.close(msg.tool_call_id, { result: textOf(msg.content) });
    }
  }

  responsesRequest(params: Json): void {
    if (!Array.isArray(params.input)) return;
    for (const item of params.input) {
      const i = obj(item);
      if (i.type === "function_call_output") this.close(i.call_id, { result: textOf(i.output) });
    }
  }

  done(o: Outcome, timer: Timer): void {
    emitCaptured(
      modelCallEvent({
        model: o.model,
        provider: "openai",
        ...(o.id ? { response_id: o.id } : {}),
        ...(o.finish ? { finish_reason: o.finish } : {}),
        ...(o.usage ? { usage: o.usage } : {}),
        timer,
      }),
      "client",
      this.options,
    );
    for (const c of o.calls) this.pairing.issued(c.id, c.name, c.args);
  }

  failed(params: Json, error: unknown, timer: Timer): void {
    emitCaptured(
      modelCallEvent({ model: String(params.model ?? "unknown"), provider: "openai", timer, error }),
      "client",
      this.options,
    );
  }
}

function patch(resource: unknown, key: string, rec: Recorder, kind: "chat" | "responses", onCall: () => void): void {
  if (typeof resource !== "object" || resource === null) return;
  const r = resource as { create?: Fn };
  if (typeof r.create !== "function" || !patchOnce(r, key)) return;
  const original = r.create;
  r.create = function create(this: unknown, body: unknown, ...rest: unknown[]) {
    onCall();
    const params = obj(body);
    if (kind === "chat") rec.chatRequest(params);
    else rec.responsesRequest(params);
    const timer = startTimer();
    const promise = original.call(this, body, ...rest) as Unwrappable;
    if (typeof promise?._thenUnwrap !== "function") return promise;
    promise.responsePromise?.then(undefined, (err: unknown) => rec.failed(params, err, timer));
    return promise._thenUnwrap((data: unknown) => {
      if (params.stream === true && typeof data === "object" && data !== null) {
        if (kind === "chat") {
          const acc = new ChatStreamAccumulator();
          observeStream(
            data,
            (e) => acc.add(e),
            (error) => {
              if (error !== undefined) return rec.failed(params, error, timer);
              if (!acc.hasUsage) warnStreamUsage();
              rec.done(chatOutcome(acc.completion(), params), timer);
            },
          );
        } else {
          let final: Json | undefined;
          observeStream(
            data,
            (e) => {
              const ev = obj(e);
              if (["response.completed", "response.incomplete", "response.failed"].includes(String(ev.type))) {
                final = obj(ev.response);
              }
            },
            (error) => {
              if (error !== undefined) return rec.failed(params, error, timer);
              if (final) rec.done(responseOutcome(final, params), timer);
            },
          );
        }
      } else if (isRecord(data)) {
        rec.done(kind === "chat" ? chatOutcome(data, params) : responseOutcome(data, params), timer);
      }
      return data;
    });
  };
}

/**
 * Record every model call made through this OpenAI client. Patches the instance in place and returns it, so
 * `wrap(new OpenAI())` reads naturally and wrapping twice is harmless.
 */
export function wrap<C extends object>(client: C, options: WrapOptions = {}): C {
  if (!patchOnce(client, "openai.client")) return client;
  const rec = new Recorder(options.sink ? { sink: options.sink } : {});
  const c = client as { chat?: { completions?: unknown }; responses?: unknown; baseURL?: unknown };
  // A client pointed at a gateway (OpenRouter, LiteLLM, Azure) records and replays without a `replay.hosts` entry.
  const onCall = () => registerClientHost(c.baseURL);
  patch(c.chat?.completions, "openai.chat", rec, "chat", onCall);
  patch(c.responses, "openai.responses", rec, "responses", onCall);
  return client;
}
