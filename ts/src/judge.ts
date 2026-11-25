import type { Judge } from "./config.js";
import type { JudgeVerdict } from "./matchers.js";

export interface LlmJudgeOptions {
  /** Send a prompt to any model and return its text reply. Provider-agnostic on purpose. */
  complete: (prompt: string) => Promise<string>;
  /** Override the grading prompt. Receives the rubric and the value as text. */
  prompt?: (rubric: string, value: string) => string;
}

export function defaultJudgePrompt(rubric: string, value: string): string {
  return [
    "You are grading the output of an AI agent against a rubric.",
    "Read the rubric and the output, then reply with only a JSON object:",
    '{"pass": true|false, "score": <number from 0 to 1>, "reason": "<one sentence>"}',
    "",
    "<rubric>",
    rubric,
    "</rubric>",
    "",
    "<output>",
    value,
    "</output>",
  ].join("\n");
}

/** Pull the first JSON object out of a model reply and coerce it into a verdict. */
export function parseVerdict(reply: string): JudgeVerdict {
  const m = /\{[\s\S]*\}/.exec(reply);
  if (!m) return { pass: false, reason: `judge reply was not JSON: ${reply.slice(0, 200)}` };
  try {
    const v = JSON.parse(m[0]) as { pass?: unknown; score?: unknown; reason?: unknown };
    const score = typeof v.score === "number" ? Math.min(1, Math.max(0, v.score)) : undefined;
    const pass = typeof v.pass === "boolean" ? v.pass : score !== undefined ? score >= 0.5 : false;
    return { pass, ...(score !== undefined ? { score } : {}), ...(typeof v.reason === "string" ? { reason: v.reason } : {}) };
  } catch {
    return { pass: false, reason: `judge reply was not valid JSON: ${m[0].slice(0, 200)}` };
  }
}

/**
 * Build an LLM-as-judge from any text completion function. Optional: nothing in the core
 * depends on it, and replayed fixtures with judge matchers still call the judge, so keep
 * judge cases in the tier that is allowed to make model calls.
 */
export function llmJudge(opts: LlmJudgeOptions): Judge {
  const build = opts.prompt ?? defaultJudgePrompt;
  return async ({ value, spec }) => {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return parseVerdict(await opts.complete(build(spec.rubric, text)));
  };
}
