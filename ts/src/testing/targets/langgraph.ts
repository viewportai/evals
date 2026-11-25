/**
 * `.langgraph()`: a LangChain chat model (`BaseChatModel`, with `bindTools`) served by a Script, for LangGraph
 * graphs, `createReactAgent` and plain LangChain. `@langchain/core` is loaded once when this module loads; without
 * it the target throws a clear error.
 */
import type { ResolvedTurn, Script, ScriptRequest } from "../script.js";

const chatModels = await import("@langchain/core/language_models/chat_models").catch(() => undefined);
const messages = await import("@langchain/core/messages").catch(() => undefined);

/** A LangChain chat model, as LangGraph accepts it. */
export type ScriptedChatModel = import("@langchain/core/language_models/chat_models").BaseChatModel;

function aiMessage(t: ResolvedTurn): unknown {
  const AIMessage = messages?.AIMessage as NonNullable<typeof messages>["AIMessage"];
  const valid = t.calls.filter((c) => c.raw === undefined);
  const invalid = t.calls.filter((c) => c.raw !== undefined);
  return new AIMessage({
    id: t.responseId,
    content: t.text,
    tool_calls: valid.map((c) => ({ id: c.id, name: c.name, args: c.args, type: "tool_call" as const })),
    invalid_tool_calls: invalid.map((c) => ({
      id: c.id,
      name: c.name,
      args: c.raw,
      error: "arguments are not valid JSON",
      type: "invalid_tool_call" as const,
    })),
    usage_metadata: {
      input_tokens: t.usage.input_tokens,
      output_tokens: t.usage.output_tokens,
      total_tokens: t.usage.input_tokens + t.usage.output_tokens,
      input_token_details: {
        cache_read: t.usage.cache_read_tokens ?? 0,
        cache_creation: t.usage.cache_write_tokens ?? 0,
      },
    },
    response_metadata: { model_name: t.model, finish_reason: t.finishReason },
  });
}

const toolName = (t: unknown): string => {
  const o = (t ?? {}) as { name?: string; function?: { name?: string } };
  return String(o.name ?? o.function?.name ?? "");
};

export function langgraphModel(script: Script): ScriptedChatModel {
  if (!chatModels || !messages) {
    throw new Error("script().langgraph() needs @langchain/core: install it as a dev dependency");
  }
  const { BaseChatModel } = chatModels;

  class ScriptedLangChainModel extends BaseChatModel {
    constructor(private readonly toolNames: string[] = []) {
      super({});
    }

    _llmType(): string {
      return "viewport-scripted";
    }

    override bindTools(tools: unknown[]): ScriptedLangChainModel {
      return new ScriptedLangChainModel(tools.map(toolName));
    }

    override async _generate(input: import("@langchain/core/messages").BaseMessage[]) {
      const request: ScriptRequest = { messages: input, tools: this.toolNames, model: script.model, raw: input };
      const t = script.next(request);
      const message = aiMessage(t) as import("@langchain/core/messages").AIMessage;
      return { generations: [{ text: t.text, message }], llmOutput: {} };
    }
  }

  return new ScriptedLangChainModel() as unknown as ScriptedChatModel;
}
