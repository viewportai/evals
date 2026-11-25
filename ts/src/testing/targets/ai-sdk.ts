/**
 * `.aiSdk()`: a Vercel AI SDK language model (provider spec v4, accepted by AI SDK 7; AI SDK 6 accepts it through
 * its compatibility layer) served by a Script. Structural, so it needs no import of `ai` or `@ai-sdk/provider`.
 */
import type { ResolvedTurn, Script, ScriptRequest } from "../script.js";

type Json = Record<string, unknown>;

/** An AI SDK language model, as `generateText({ model })` and `wrapLanguageModel({ model })` accept it. */
export type ScriptedLanguageModel = Exclude<import("ai").LanguageModel, string>;

/** The structural shape implemented here (provider spec v4). */
interface SpecV4Model {
  readonly specificationVersion: "v4";
  readonly provider: string;
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]>;
  doGenerate(options: Json): Promise<Json>;
  doStream(options: Json): Promise<Json>;
}

const usage = (t: ResolvedTurn): Json => ({
  inputTokens: {
    total: t.usage.input_tokens,
    noCache: t.usage.input_tokens - (t.usage.cache_read_tokens ?? 0) - (t.usage.cache_write_tokens ?? 0),
    cacheRead: t.usage.cache_read_tokens ?? 0,
    cacheWrite: t.usage.cache_write_tokens ?? 0,
  },
  outputTokens: { total: t.usage.output_tokens, text: t.usage.output_tokens, reasoning: 0 },
});

const finishReason = (t: ResolvedTurn): Json => ({
  unified: t.calls.length ? "tool-calls" : "stop",
  raw: t.finishReason,
});

const toolCalls = (t: ResolvedTurn): Json[] =>
  t.calls.map((c) => ({
    type: "tool-call",
    toolCallId: c.id,
    toolName: c.name,
    input: c.raw ?? JSON.stringify(c.args),
  }));

function request(options: Json): ScriptRequest {
  const tools = Array.isArray(options.tools) ? options.tools.map((x) => String((x as Json).name)) : [];
  return { messages: Array.isArray(options.prompt) ? options.prompt : [], tools, raw: options };
}

export function aiSdkModel(script: Script): ScriptedLanguageModel {
  const model: SpecV4Model = {
    specificationVersion: "v4",
    provider: "fake",
    modelId: script.model,
    supportedUrls: {},
    async doGenerate(options) {
      const t = script.next(request(options));
      const content: Json[] = [];
      if (t.text) content.push({ type: "text", text: t.text });
      content.push(...toolCalls(t));
      return {
        content,
        finishReason: finishReason(t),
        usage: usage(t),
        response: { id: t.responseId, modelId: t.model, timestamp: new Date(0) },
        warnings: [],
      };
    },
    async doStream(options) {
      const t = script.next(request(options));
      const parts: Json[] = [
        { type: "stream-start", warnings: [] },
        { type: "response-metadata", id: t.responseId, modelId: t.model, timestamp: new Date(0) },
      ];
      if (t.text) {
        parts.push(
          { type: "text-start", id: "text_1" },
          { type: "text-delta", id: "text_1", delta: t.text },
          { type: "text-end", id: "text_1" },
        );
      }
      for (const c of toolCalls(t)) {
        parts.push(
          { type: "tool-input-start", id: c.toolCallId, toolName: c.toolName },
          { type: "tool-input-delta", id: c.toolCallId, delta: c.input },
          { type: "tool-input-end", id: c.toolCallId },
          c,
        );
      }
      parts.push({ type: "finish", usage: usage(t), finishReason: finishReason(t) });
      const stream = new ReadableStream<Json>({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      });
      return { stream };
    },
  };
  return model as unknown as ScriptedLanguageModel;
}
