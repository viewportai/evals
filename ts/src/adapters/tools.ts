import type { AgentInput } from "../agent.js";
import { errorMessage, round, type Recorder } from "../recorder.js";

/** A tool the built-in provider loops can expose to the model and execute. */
export interface ToolDefinition {
  description?: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
  handler: (args: Record<string, unknown>, input: AgentInput) => unknown | Promise<unknown>;
}

export type ToolSet = Record<string, ToolDefinition>;

export interface ExecutedTool {
  content: string;
  isError: boolean;
}

/** Execute one tool call, record it, and return the string content to send back to the model. */
export async function executeTool(
  tools: ToolSet,
  name: string,
  rawArgs: unknown,
  id: string | undefined,
  input: AgentInput,
  rec: Recorder,
): Promise<ExecutedTool> {
  let args: Record<string, unknown> = {};
  const t0 = performance.now();
  try {
    args = typeof rawArgs === "string" ? (rawArgs.trim() ? JSON.parse(rawArgs) : {}) : ((rawArgs ?? {}) as Record<string, unknown>);
  } catch {
    const error = `invalid JSON arguments: ${String(rawArgs).slice(0, 200)}`;
    rec.toolCall({ name, args: rawArgs, error, id });
    return { content: error, isError: true };
  }
  const def = tools[name];
  if (!def) {
    const error = `unknown tool: ${name}`;
    rec.toolCall({ name, args, error, id });
    return { content: error, isError: true };
  }
  try {
    const result = await def.handler(args, input);
    rec.toolCall({ name, args, result, id, latency_ms: round(performance.now() - t0) });
    return { content: typeof result === "string" ? result : JSON.stringify(result ?? null), isError: false };
  } catch (err) {
    const error = errorMessage(err);
    rec.toolCall({ name, args, error, id, latency_ms: round(performance.now() - t0) });
    return { content: error, isError: true };
  }
}
