/**
 * `@viewportai/evals/testing`: scripted model fakes for every stack, fake tools, fake judges and in-memory fixture
 * stores (FOUNDATIONS 9, DESIGN 12). Test-only; never imported by the main entry.
 *
 * ```ts
 * import { script, toolCall, reply } from "@viewportai/evals/testing";
 *
 * const model = script(toolCall("lookup_order", { order_id: "A-1001" }), reply("Refund R-1001 issued."));
 * await generateText({ model: model.aiSdk(), tools, prompt });   // .anthropic() .openai() .openaiAgents() .langgraph()
 * model.assertConsumed();
 * ```
 */
import { Script, type ScriptOptions, type ScriptStep } from "./script.js";
import { aiSdkModel, type ScriptedLanguageModel } from "./targets/ai-sdk.js";
import { type FetchLike, scriptFetch } from "./targets/http.js";
import { langgraphModel, type ScriptedChatModel } from "./targets/langgraph.js";
import { openaiAgentsModel, type ScriptedAgentsModel } from "./targets/openai-agents.js";
import { type ScriptServer, serveScript } from "./targets/server.js";

export { collect, FakeClock, normalize, SequentialIds, TrajectoryBuilder, trajectory } from "@viewportai/core/testing";
export { memoryFixtureStore } from "../fixture.js";
export { type FakeJudge, type FakeJudgeScript, fakeJudge } from "../judge/index.js";
export { type FakeTool, type FakeToolCall, type FakeToolOptions, fakeTool } from "./fake-tool.js";
export {
  estimateOutputTokens,
  type ModelTurn,
  type ResolvedTurn,
  reply,
  Script,
  type ScriptedCall,
  type ScriptOptions,
  type ScriptRequest,
  type ScriptStep,
  type ScriptUsage,
  toolCall,
  toolError,
  turn,
  type WhenStep,
  when,
} from "./script.js";
export type { ScriptedLanguageModel } from "./targets/ai-sdk.js";
export { type FetchLike, scriptFetch } from "./targets/http.js";
export type { ScriptedChatModel } from "./targets/langgraph.js";
export type { ScriptedAgentsModel } from "./targets/openai-agents.js";
export { type ScriptServer, serveScript } from "./targets/server.js";

// Optional SDKs, loaded once so the targets below stay synchronous. A missing SDK only disables its target.
const anthropicSdk = await import("@anthropic-ai/sdk").catch(() => undefined);
const openaiSdk = await import("openai").catch(() => undefined);

const missing = (target: string, pkg: string): never => {
  throw new Error(`script().${target}() needs ${pkg}: install it as a dev dependency`);
};

/** A Script with one target per stack. Every target draws from the same turns. */
export class ScriptedModel extends Script {
  /** A `fetch` that speaks the Anthropic and OpenAI HTTP APIs. Give it to any client that accepts `fetch`. */
  fetch(): FetchLike {
    return scriptFetch(this);
  }

  /** A Vercel AI SDK language model: `generateText({ model: model.aiSdk(), ... })`. */
  aiSdk(): ScriptedLanguageModel {
    return aiSdkModel(this);
  }

  /**
   * Serve this script to the Claude Agent SDK's Claude Code child process: spread `env` into the query's
   * `options.env`, and `close()` when done. Starts a local HTTP server on 127.0.0.1.
   */
  async claudeAgentSdk(): Promise<ScriptServer & { env: Record<string, string> }> {
    const server = await serveScript(this);
    return {
      ...server,
      env: {
        ANTHROPIC_BASE_URL: server.url,
        ANTHROPIC_API_KEY: "fake",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    };
  }

  /** A LangChain chat model for LangGraph: `createReactAgent({ llm: model.langgraph(), tools })`. */
  langgraph(): ScriptedChatModel {
    return langgraphModel(this);
  }

  /** An OpenAI Agents SDK model: `new Agent({ name, model: model.openaiAgents() })`. */
  openaiAgents(): ScriptedAgentsModel {
    return openaiAgentsModel(this);
  }

  /** A real `@anthropic-ai/sdk` client served by this script. */
  anthropic(): import("@anthropic-ai/sdk").default {
    const Anthropic = anthropicSdk?.default ?? missing("anthropic", "@anthropic-ai/sdk");
    return new Anthropic({ apiKey: "fake", baseURL: "https://api.anthropic.com", fetch: this.fetch(), maxRetries: 0 });
  }

  /** A real `openai` client served by this script (Chat Completions and Responses). */
  openai(): import("openai").default {
    const OpenAI = openaiSdk?.default ?? missing("openai", "openai");
    return new OpenAI({ apiKey: "fake", baseURL: "https://api.openai.com/v1", fetch: this.fetch(), maxRetries: 0 });
  }
}

/** A scripted model. Steps are served in order, one per model request. */
export function script(...steps: Array<ScriptStep | ScriptOptions>): ScriptedModel {
  const last = steps[steps.length - 1];
  const isStep = (s: unknown): s is ScriptStep => typeof s === "object" && s !== null && "kind" in s;
  const options = last !== undefined && !isStep(last) ? (last as ScriptOptions) : {};
  return new ScriptedModel(steps.filter(isStep), options);
}
