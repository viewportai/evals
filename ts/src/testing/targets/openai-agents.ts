/**
 * `.openaiAgents()`: an OpenAI Agents SDK `Model` served by a Script. Structural (`getResponse`,
 * `getStreamedResponse`), so it needs no import of `@openai/agents`.
 */
import type { ResolvedTurn, Script, ScriptRequest } from "../script.js";

type Json = Record<string, unknown>;

/** An Agents SDK `Model`, as `new Agent({ model })` accepts it. */
export type ScriptedAgentsModel = import("@openai/agents").Model;

/** The structural shape implemented here. */
interface AgentsModelImpl {
  getResponse(request: Json): Promise<Json>;
  getStreamedResponse(request: Json): AsyncIterable<Json>;
}

function request(r: Json): ScriptRequest {
  const tools = [...((r.tools as Json[] | undefined) ?? []), ...((r.handoffs as Json[] | undefined) ?? [])].map((t) =>
    String(t.name ?? t.toolName ?? ""),
  );
  const input = r.input;
  return { messages: Array.isArray(input) ? input : input === undefined ? [] : [input], tools, raw: r };
}

const usage = (t: ResolvedTurn): Json => ({
  requests: 1,
  inputTokens: t.usage.input_tokens,
  outputTokens: t.usage.output_tokens,
  totalTokens: t.usage.input_tokens + t.usage.output_tokens,
  inputTokensDetails: [{ cached_tokens: t.usage.cache_read_tokens ?? 0 }],
  outputTokensDetails: [{ reasoning_tokens: 0 }],
});

function output(t: ResolvedTurn): Json[] {
  const items: Json[] = [];
  if (t.text) {
    items.push({
      type: "message",
      id: `msg_${t.responseId}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: t.text }],
    });
  }
  for (const c of t.calls) {
    items.push({
      type: "function_call",
      id: `fc_${c.id}`,
      callId: c.id,
      name: c.name,
      arguments: c.raw ?? JSON.stringify(c.args),
      status: "completed",
    });
  }
  return items;
}

export function openaiAgentsModel(script: Script): ScriptedAgentsModel {
  const model: AgentsModelImpl = {
    async getResponse(r) {
      const t = script.next(request(r));
      return { usage: usage(t), output: output(t), responseId: t.responseId };
    },
    async *getStreamedResponse(r) {
      const t = script.next(request(r));
      yield { type: "response_started" };
      if (t.text) yield { type: "output_text_delta", delta: t.text };
      yield { type: "response_done", response: { id: t.responseId, usage: usage(t), output: output(t) } };
    },
  };
  return model as unknown as ScriptedAgentsModel;
}
