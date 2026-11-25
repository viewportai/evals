import { resolveConfig, type Config } from "../src/config.js";
import type { EvalContext } from "../src/assertions/types.js";
import { CaseSchema, type Case } from "../src/schema.js";
import { parseTrajectory, type Trajectory, type TrajectoryInput } from "../src/trajectory.js";

export const model = (input = 100, output = 20, extra: Record<string, unknown> = {}) => ({
  type: "model_call" as const,
  model: "test-model",
  input_tokens: input,
  output_tokens: output,
  ...extra,
});

export const tool = (name: string, args: unknown = {}, result: unknown = { ok: true }, error?: string) => ({
  type: "tool_call" as const,
  name,
  args,
  result,
  ...(error ? { error } : {}),
});

export const traj = (events: TrajectoryInput["events"], output: unknown = "done", extra: Partial<TrajectoryInput> = {}): Trajectory =>
  parseTrajectory({ events, output, ...extra });

export const mkCase = (c: Record<string, unknown>): Case =>
  CaseSchema.parse({ id: "t", input: "hi", expect: {}, ...c });

export const TEST_PRICES = { "test-model": { input: 1, output: 5 } };

export function ctxFor(c: Case, config: Config = {}): EvalContext {
  const resolved = resolveConfig({ pricing: TEST_PRICES, ...config });
  return { case: c, prices: resolved.pricing, plugins: resolved.assertions, match: {} };
}
