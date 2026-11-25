import type { Agent } from "../agent.js";
import { Recorder, round } from "../recorder.js";
import { executeTool, type ToolSet } from "./tools.js";

/**
 * Minimal structural types for an OpenAI-compatible Chat Completions client. Any client with
 * `chat.completions.create` works: the official `openai` SDK, or a thin wrapper around
 * fetch for OpenAI-compatible servers (vLLM, Ollama, OpenRouter, LiteLLM, ...).
 * No SDK is bundled; you pass the client in.
 */
export interface OpenAIToolCall {
  id: string;
  type?: "function";
  function: { name: string; arguments: string };
}

export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAIChatCompletion {
  model?: string;
  choices: Array<{ message: OpenAIMessage; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}

export interface OpenAICompatibleClient {
  chat: { completions: { create(body: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<OpenAIChatCompletion> } };
}

export interface OpenAIToolLoopOptions {
  client: OpenAICompatibleClient;
  model: string;
  tools: ToolSet;
  system?: string;
  /** Maximum model calls before the run fails. Default 10. */
  maxTurns?: number;
  /** Extra request fields (temperature, max_tokens, ...). */
  params?: Record<string, unknown>;
}

/** Run a standard tool-use loop against an OpenAI-compatible Chat Completions endpoint. */
export function openaiToolLoop(opts: OpenAIToolLoopOptions): Agent {
  const maxTurns = opts.maxTurns ?? 10;
  const toolDefs = Object.entries(opts.tools).map(([name, t]) => ({
    type: "function",
    function: { name, description: t.description ?? "", parameters: t.parameters },
  }));

  return {
    async run(input) {
      const rec = new Recorder();
      const messages: OpenAIMessage[] = [];
      if (opts.system) messages.push({ role: "system", content: opts.system });
      for (const m of input.messages) messages.push({ role: m.role, content: m.content });

      try {
        for (let turn = 0; turn < maxTurns; turn++) {
          const t0 = performance.now();
          const res = await opts.client.chat.completions.create(
            { model: opts.model, messages, ...(toolDefs.length ? { tools: toolDefs } : {}), ...opts.params },
            { signal: input.signal },
          );
          const choice = res.choices[0];
          if (!choice) throw new Error("model returned no choices");
          const cached = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
          rec.modelCall({
            model: res.model ?? opts.model,
            input_tokens: (res.usage?.prompt_tokens ?? 0) - cached,
            output_tokens: res.usage?.completion_tokens ?? 0,
            cache_read_tokens: cached || undefined,
            latency_ms: round(performance.now() - t0),
            stop_reason: choice.finish_reason ?? undefined,
          });

          const msg = choice.message;
          messages.push({ role: "assistant", content: msg.content ?? null, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
          if (msg.content) rec.message("assistant", msg.content);

          if (!msg.tool_calls?.length) return rec.finish(msg.content ?? "");

          for (const call of msg.tool_calls) {
            const r = await executeTool(opts.tools, call.function.name, call.function.arguments, call.id, input, rec);
            messages.push({ role: "tool", tool_call_id: call.id, content: r.content });
          }
        }
        throw new Error(`exceeded maxTurns (${maxTurns}) without a final answer`);
      } catch (err) {
        return rec.finish(undefined, err);
      }
    },
  };
}
