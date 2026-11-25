/**
 * `fakeTool(name, { returns | raises })`: a core Tool whose behavior is scripted and whose calls are recorded. It is
 * a recorded tool, so every call also lands in the trajectory as a `tool_call` event.
 */
import type { ToolContext } from "@viewportai/core";
import { fakeTool as coreFakeTool, type FakeTool } from "@viewportai/core/testing";

export type { FakeTool, FakeToolCall } from "@viewportai/core/testing";

export interface FakeToolOptions<R> {
  description?: string;
  input_schema?: Record<string, unknown>;
  /** Returned on every call. */
  returns?: R;
  /** Thrown on every call (a string becomes an `Error` with that message). */
  raises?: Error | string;
  /** Computes the result from the args; wins over `returns`. */
  handler?: (args: Record<string, unknown>, context: ToolContext) => R | Promise<R>;
}

/** A fake tool. With no behavior given it returns `null`. Inspect `.calls` afterwards. */
export function fakeTool<R = unknown>(name: string, options: FakeToolOptions<R> = {}): FakeTool<R> {
  const { raises, returns, handler, ...descriptor } = options;
  const behavior = (args: Record<string, unknown>, context: ToolContext): R | Promise<R> => {
    if (raises !== undefined) throw typeof raises === "string" ? new Error(raises) : raises;
    if (handler) return handler(args, context);
    return (returns === undefined ? null : structuredClone(returns)) as R;
  };
  return coreFakeTool<R>(name, behavior, descriptor);
}
