import type { Agent } from "../agent.js";
import { Recorder, round } from "../recorder.js";
import { executeTool, type ToolSet } from "./tools.js";

/**
 * Minimal structural types for the Anthropic Messages API. Pass an `@anthropic-ai/sdk`
 * client (`new Anthropic()`); it satisfies this interface. No SDK is bundled.
 */
export interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  [key: string]: unknown;
}

export interface AnthropicMessage {
  model?: string;
  content: AnthropicContentBlock[];
  stop_reason?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}

export interface AnthropicMessagesClient {
  messages: { create(body: any, opts?: { signal?: AbortSignal }): Promise<AnthropicMessage> };
}

export interface AnthropicToolLoopOptions {
  client: AnthropicMessagesClient;
  /** e.g. "claude-opus-5-5". */
  model: string;
  tools: ToolSet;
  system?: string;
  /** Default 16000. */
  maxTokens?: number;
  /** Maximum model calls before the run fails. Default 10. */
  maxTurns?: number;
  /** Extra request fields (thinking, output_config, ...). */
  params?: Record<string, unknown>;
}

type AnthropicParam = { role: "user" | "assistant"; content: string | AnthropicContentBlock[] };

/** Run a manual tool-use loop against the Anthropic Messages API. */
export function anthropicToolLoop(opts: AnthropicToolLoopOptions): Agent {
  const maxTurns = opts.maxTurns ?? 10;
  const toolDefs = Object.entries(opts.tools).map(([name, t]) => ({
    name,
    description: t.description ?? "",
    input_schema: t.parameters,
  }));

  return {
    async run(input) {
      const rec = new Recorder();
      const systemParts = opts.system ? [opts.system] : [];
      const messages: AnthropicParam[] = [];
      for (const m of input.messages) {
        if (m.role === "system") systemParts.push(m.content);
        else messages.push({ role: m.role, content: m.content });
      }

      try {
        for (let turn = 0; turn < maxTurns; turn++) {
          const t0 = performance.now();
          const res = await opts.client.messages.create(
            {
              model: opts.model,
              max_tokens: opts.maxTokens ?? 16000,
              ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
              ...(toolDefs.length ? { tools: toolDefs } : {}),
              messages,
              ...opts.params,
            },
            { signal: input.signal },
          );
          rec.modelCall({
            model: res.model ?? opts.model,
            input_tokens: res.usage?.input_tokens ?? 0,
            output_tokens: res.usage?.output_tokens ?? 0,
            cache_read_tokens: res.usage?.cache_read_input_tokens ?? undefined,
            cache_write_tokens: res.usage?.cache_creation_input_tokens ?? undefined,
            latency_ms: round(performance.now() - t0),
            stop_reason: res.stop_reason ?? undefined,
          });

          const text = res.content
            .filter((b) => b.type === "text")
            .map((b) => b.text ?? "")
            .join("");
          if (text) rec.message("assistant", text);

          if (res.stop_reason === "refusal") throw new Error("model refused (stop_reason: refusal)");

          // Keep the full content (including thinking blocks) in history.
          messages.push({ role: "assistant", content: res.content });

          if (res.stop_reason === "pause_turn") continue;

          const toolUses = res.content.filter((b) => b.type === "tool_use");
          if (res.stop_reason !== "tool_use" || toolUses.length === 0) return rec.finish(text);

          // All tool results go back in a single user message.
          const results: AnthropicContentBlock[] = [];
          for (const block of toolUses) {
            const r = await executeTool(opts.tools, block.name ?? "", block.input, block.id, input, rec);
            results.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: r.content,
              ...(r.isError ? { is_error: true } : {}),
            });
          }
          messages.push({ role: "user", content: results });
        }
        throw new Error(`exceeded maxTurns (${maxTurns}) without a final answer`);
      } catch (err) {
        return rec.finish(undefined, err);
      }
    },
  };
}
