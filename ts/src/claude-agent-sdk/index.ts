/**
 * Capture for the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`).
 *
 * ```ts
 * import { query } from "@viewportai/evals/claude-agent-sdk";   // same signature as the SDK's query()
 *
 * for await (const message of query({ prompt: "Refund order A-1001", options })) { ... }
 * ```
 *
 * - Tool calls come from hooks merged into your options (yours still run): `PreToolUse` starts a call,
 *   `PostToolUse` ends it with the result, `PostToolUseFailure` with the error. `SubagentStart` / `SubagentStop`
 *   become `agent` events, and calls made inside a subagent are parented to it.
 * - Model calls come from the message stream: one `model_call` per assistant message id (a message streamed in
 *   several parts counts once), with input and cache tokens; output tokens are reconciled from the result.
 * - The result message gives `output`, and `total_cost_usd` is spread over the model calls by output share.
 * - Record and replay: the SDK runs Claude Code in a child process, so inside a recording `trace()` the child is
 *   pointed at a local replay proxy (`ANTHROPIC_BASE_URL`) for the life of the query.
 *
 * `capture(options)` merges only the hooks, for code that cannot swap `query`; it records tool calls, not model
 * calls.
 */
import {
  type HookCallback,
  type HookCallbackMatcher,
  type HookEvent,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import type { Event } from "@viewportai/core";
import { anthropicUsage } from "../anthropic/index.js";
import {
  type CaptureOptions,
  compact,
  emitCaptured,
  isRecord,
  modelCallEvent,
  startTimer,
  type Timer,
  toolCallEvent,
} from "../capture/index.js";
import { currentSession, startReplayProxy } from "../replay/index.js";

export type { CaptureOptions } from "../capture/index.js";

type Json = Record<string, unknown>;

/** Per-query capture state: open tool calls and subagents. */
class Capture {
  private readonly tools = new Map<string, { timer: Timer; name: string; args: unknown; parent?: string }>();
  private readonly subagents = new Map<string, { timer: Timer; type: string }>();
  constructor(readonly options: CaptureOptions) {}

  private emit(e: Event): void {
    emitCaptured(e, "framework", this.options);
  }

  private parentFor(input: Json): string | undefined {
    const id = typeof input.agent_id === "string" ? input.agent_id : undefined;
    return id && this.subagents.has(id) ? `cas_${id}` : undefined;
  }

  readonly hook: HookCallback = async (raw) => {
    const input = raw as unknown as Json;
    const useId = String(input.tool_use_id ?? "");
    switch (input.hook_event_name) {
      case "PreToolUse": {
        const parent = this.parentFor(input);
        this.tools.set(useId, {
          timer: startTimer(),
          name: String(input.tool_name),
          args: input.tool_input,
          ...(parent ? { parent } : {}),
        });
        break;
      }
      case "PostToolUse":
      case "PostToolUseFailure": {
        const open = this.tools.get(useId);
        this.tools.delete(useId);
        const failed = input.hook_event_name === "PostToolUseFailure";
        this.emit(
          toolCallEvent(
            compact({
              tool_name: String(input.tool_name),
              call_id: useId || undefined,
              parent_id: open?.parent ?? this.parentFor(input),
              args: input.tool_input,
              ...(failed
                ? { error: { type: "ToolError", message: String(input.error ?? "tool failed") } }
                : { result: input.tool_response }),
              started_at: open?.timer.startedAt,
              latency_ms: typeof input.duration_ms === "number" ? input.duration_ms : open?.timer.elapsed(),
            }),
          ),
        );
        break;
      }
      case "SubagentStart":
        this.subagents.set(String(input.agent_id), {
          timer: startTimer(),
          type: String(input.agent_type ?? "subagent"),
        });
        break;
      case "SubagentStop": {
        const id = String(input.agent_id);
        const sub = this.subagents.get(id);
        this.emit(
          compact({
            type: "agent",
            id: `cas_${id}`,
            name: String(input.agent_type ?? sub?.type ?? "subagent"),
            started_at: sub?.timer.startedAt,
            latency_ms: sub?.timer.elapsed(),
            output: typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined,
          }) as unknown as Event,
        );
        this.subagents.delete(id);
        break;
      }
    }
    return {};
  };

  /** `options` with this capture's hooks appended to the user's own. */
  merge(options: Options = {}): Options {
    const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...(options.hooks ?? {}) };
    for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop"] as const) {
      hooks[event] = [...(hooks[event] ?? []), { hooks: [this.hook] }];
    }
    return { ...options, hooks };
  }
}

/** Merge capture hooks into Agent SDK options (tool calls and subagents only; use `query` for model calls). */
export function capture(options: Options = {}, captureOptions: CaptureOptions = {}): Options {
  return new Capture(captureOptions).merge(options);
}

/** Turns the message stream into model_call events and the run's output. */
class MessageObserver {
  private readonly calls = new Map<
    string,
    { model: string; usage: Json; hasId: boolean; stop?: string; parent?: string; timer: Timer }
  >();
  private readonly order: string[] = [];
  private timer = startTimer();
  output: unknown;

  constructor(private readonly capture: Capture) {}

  observe(m: SDKMessage): void {
    const msg = m as unknown as Json;
    if (msg.type === "assistant" && isRecord(msg.message)) {
      const message = msg.message;
      const id = String(message.id ?? `${this.order.length}`);
      const known = this.calls.get(id);
      const usage = isRecord(message.usage) ? message.usage : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const stop =
        typeof message.stop_reason === "string"
          ? message.stop_reason
          : content.some((b) => isRecord(b) && b.type === "tool_use")
            ? "tool_use"
            : undefined;
      if (known) {
        // The same API message delivered in parts: keep the largest counts seen.
        for (const [k, v] of Object.entries(usage))
          if (typeof v === "number" && v > Number(known.usage[k] ?? 0)) known.usage[k] = v;
        if (stop) known.stop = stop;
      } else {
        const parent = typeof msg.parent_tool_use_id === "string" ? msg.parent_tool_use_id : undefined;
        this.calls.set(id, {
          model: String(message.model ?? "unknown"),
          usage: { ...usage },
          hasId: typeof message.id === "string",
          ...(stop ? { stop } : {}),
          ...(parent ? { parent } : {}),
          timer: this.timer,
        });
        this.order.push(id);
      }
      this.timer = startTimer();
    } else if (msg.type === "user") {
      this.timer = startTimer();
    } else if (msg.type === "result") {
      this.finish(msg);
    }
  }

  private finish(result: Json): void {
    if (typeof result.result === "string") this.output = result.result;
    const cost = typeof result.total_cost_usd === "number" ? result.total_cost_usd : undefined;
    // Streamed assistant messages carry no stop reason; the result's applies to the last call.
    const last = this.calls.get(this.order[this.order.length - 1] ?? "");
    if (last && !last.stop && typeof result.stop_reason === "string") last.stop = result.stop_reason;
    const outputs = this.order.map((id) => Number(this.calls.get(id)?.usage.output_tokens ?? 0));
    const totalOut = outputs.reduce((a, b) => a + b, 0);
    this.order.forEach((id, i) => {
      const c = this.calls.get(id);
      if (!c) return;
      const usage = anthropicUsage(c.usage);
      const share =
        cost === undefined
          ? undefined
          : totalOut > 0
            ? (cost * (outputs[i] ?? 0)) / totalOut
            : cost / this.order.length;
      const e = modelCallEvent({
        model: c.model,
        provider: "anthropic",
        ...(c.hasId ? { response_id: id } : {}),
        ...(usage || share !== undefined
          ? { usage: { ...(usage ?? {}), ...(share !== undefined ? { cost_usd: share } : {}) } }
          : {}),
        ...(c.stop ? { finish_reason: c.stop } : {}),
      });
      emitCaptured(
        { ...e, started_at: c.timer.startedAt, ...(c.parent ? { parent_id: c.parent } : {}) } as Event,
        "framework",
        this.capture.options,
      );
    });
    this.calls.clear();
    this.order.length = 0;
  }
}

export interface QueryParams {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}

/**
 * The SDK's `query()`, captured: hooks merged, the message stream observed, and the child process pointed at the
 * replay proxy inside a recording `trace()`. Returns the SDK's own `Query` (control methods included).
 */
export function query(params: QueryParams, captureOptions: CaptureOptions = {}): Query {
  const cap = new Capture(captureOptions);
  const observer = new MessageObserver(cap);
  const session = currentSession();
  let inner: Query | undefined;
  let closeProxy: (() => Promise<void>) | undefined;

  const start = async (): Promise<Query> => {
    if (inner) return inner;
    let options = cap.merge(params.options);
    if (session) {
      const env = { ...process.env, ...(params.options?.env ?? {}) };
      const proxy = await startReplayProxy(session, {
        ...(env.ANTHROPIC_BASE_URL ? { upstream: env.ANTHROPIC_BASE_URL } : {}),
      });
      closeProxy = () => proxy.close();
      // The proxy's default route is the child's own base URL (or the Anthropic API), so custom gateways keep working.
      options = { ...options, env: { ...env, ANTHROPIC_BASE_URL: proxy.url } };
    }
    inner = sdkQuery({ prompt: params.prompt, options });
    return inner;
  };
  const done = async () => {
    const close = closeProxy;
    closeProxy = undefined;
    await close?.();
  };

  const iterator: AsyncGenerator<SDKMessage, void> & AsyncDisposable = {
    async next() {
      try {
        const r = await (await start()).next();
        if (r.done) await done();
        else observer.observe(r.value);
        return r;
      } catch (err) {
        await done();
        throw err;
      }
    },
    async return(value?: unknown) {
      await done();
      return inner ? inner.return(value as undefined) : { done: true, value: undefined };
    },
    async throw(err?: unknown) {
      await done();
      if (inner) return inner.throw(err);
      throw err;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    async [Symbol.asyncDispose]() {
      await this.return(undefined);
    },
  };

  // Control methods (interrupt, setPermissionMode, ...) forward to the SDK's Query once it exists.
  return new Proxy(iterator, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (prop === "close") {
        return () => {
          void done();
          inner?.close();
        };
      }
      return async (...args: unknown[]) => {
        const q = (await start()) as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>;
        return q[prop]?.(...args);
      };
    },
  }) as unknown as Query;
}
