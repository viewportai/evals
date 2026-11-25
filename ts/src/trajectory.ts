import { z } from "zod";

/**
 * The normalized trajectory. Every adapter produces this shape and every assertion reads it.
 * The core never knows which framework or provider produced it.
 */

export const ModelCallEventSchema = z.object({
  type: z.literal("model_call"),
  model: z.string(),
  input_tokens: z.number().int().nonnegative().default(0),
  output_tokens: z.number().int().nonnegative().default(0),
  cache_read_tokens: z.number().int().nonnegative().optional(),
  cache_write_tokens: z.number().int().nonnegative().optional(),
  /** Cost in USD if the provider or adapter reports it. Otherwise computed from the price table. */
  cost: z.number().nonnegative().optional(),
  latency_ms: z.number().nonnegative().optional(),
  stop_reason: z.string().optional(),
});

export const ToolCallEventSchema = z.object({
  type: z.literal("tool_call"),
  name: z.string(),
  args: z.unknown().optional(),
  result: z.unknown().optional(),
  /** Error message when the tool failed. Absent or null means success. */
  error: z.string().nullable().optional(),
  id: z.string().optional(),
  latency_ms: z.number().nonnegative().optional(),
});

export const MessageEventSchema = z.object({
  type: z.literal("message"),
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
});

export const TrajectoryEventSchema = z.discriminatedUnion("type", [
  ModelCallEventSchema,
  ToolCallEventSchema,
  MessageEventSchema,
]);

export const TrajectorySchema = z.object({
  events: z.array(TrajectoryEventSchema),
  /** Final output of the agent: a string, or any JSON value for structured agents. */
  output: z.unknown(),
  /** Wall-clock latency of the whole run. Falls back to the sum of event latencies. */
  latency_ms: z.number().nonnegative().optional(),
  /** Set when the agent threw. A trajectory with an error fails every case unless `expect.error` allows it. */
  error: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export type ModelCallEvent = z.infer<typeof ModelCallEventSchema>;
export type ToolCallEvent = z.infer<typeof ToolCallEventSchema>;
export type MessageEvent = z.infer<typeof MessageEventSchema>;
export type TrajectoryEvent = z.infer<typeof TrajectoryEventSchema>;
export type Trajectory = z.infer<typeof TrajectorySchema>;

/** Input fields accepted when constructing events by hand (defaults applied by parse). */
export type TrajectoryInput = z.input<typeof TrajectorySchema>;

export function parseTrajectory(value: unknown): Trajectory {
  return TrajectorySchema.parse(value);
}

export const modelCalls = (t: Trajectory): ModelCallEvent[] =>
  t.events.filter((e): e is ModelCallEvent => e.type === "model_call");

export const toolCalls = (t: Trajectory): ToolCallEvent[] =>
  t.events.filter((e): e is ToolCallEvent => e.type === "tool_call");

export const messages = (t: Trajectory): MessageEvent[] =>
  t.events.filter((e): e is MessageEvent => e.type === "message");

export function totalLatencyMs(t: Trajectory): number {
  if (t.latency_ms !== undefined) return t.latency_ms;
  let sum = 0;
  for (const e of t.events) if (e.type !== "message" && e.latency_ms) sum += e.latency_ms;
  return sum;
}

/** Concatenate trajectories from several turns of one conversation. */
export function mergeTrajectories(parts: Trajectory[]): Trajectory {
  const last = parts[parts.length - 1];
  const errored = parts.find((p) => p.error !== undefined);
  const merged: Trajectory = {
    events: parts.flatMap((p) => p.events),
    output: last?.output,
  };
  if (parts.every((p) => p.latency_ms !== undefined)) {
    merged.latency_ms = parts.reduce((s, p) => s + (p.latency_ms ?? 0), 0);
  }
  if (errored?.error !== undefined) merged.error = errored.error;
  const meta = Object.assign({}, ...parts.map((p) => p.meta ?? {}));
  if (Object.keys(meta).length > 0) merged.meta = meta;
  return merged;
}
