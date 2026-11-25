import { parseTrajectory, type Trajectory, type TrajectoryEvent } from "./trajectory.js";

type ModelCallInput = {
  model: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost?: number;
  latency_ms?: number;
  stop_reason?: string;
};

type ToolCallInput = {
  name: string;
  args?: unknown;
  result?: unknown;
  error?: string | null;
  id?: string;
  latency_ms?: number;
};

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Collects trajectory events while an agent runs. Adapters use it internally; you can use it
 * directly to instrument any framework (see examples/langgraph).
 */
export class Recorder {
  readonly events: TrajectoryEvent[] = [];
  readonly meta: Record<string, unknown> = {};
  private readonly started = performance.now();

  modelCall(e: ModelCallInput): void {
    this.events.push({ type: "model_call", input_tokens: 0, output_tokens: 0, ...stripUndefined(e) });
  }

  toolCall(e: ToolCallInput): void {
    this.events.push({ type: "tool_call", ...stripUndefined(e) });
  }

  message(role: "system" | "user" | "assistant" | "tool", content: string): void {
    this.events.push({ type: "message", role, content });
  }

  /**
   * Wrap a tool implementation so every call is recorded with args, result, error and latency.
   * Errors are recorded and rethrown, so your agent's own error handling still runs.
   */
  tool<A, R>(name: string, fn: (args: A) => R | Promise<R>): (args: A) => Promise<R> {
    return async (args: A) => {
      const t0 = performance.now();
      try {
        const result = await fn(args);
        this.toolCall({ name, args, result, latency_ms: round(performance.now() - t0) });
        return result;
      } catch (err) {
        this.toolCall({ name, args, error: errorMessage(err), latency_ms: round(performance.now() - t0) });
        throw err;
      }
    };
  }

  /** Build the final trajectory. */
  finish(output: unknown, error?: unknown): Trajectory {
    const t: Trajectory = {
      events: this.events,
      output,
      latency_ms: round(performance.now() - this.started),
    };
    if (error !== undefined) t.error = errorMessage(error);
    if (Object.keys(this.meta).length) t.meta = this.meta;
    return parseTrajectory(t);
  }
}

export const round = (n: number) => Math.round(n * 100) / 100;

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
