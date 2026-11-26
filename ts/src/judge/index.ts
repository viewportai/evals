/**
 * Judges grade values for `judge` matchers (`output: { judge: { rubric: "..." } }`). A Judge is core's
 * `(request) => Promise<{ passed, score?, reason? }>`. Viewport Evals never calls a model on its own: `llmJudge`
 * builds a judge from any completion function you give it, and verdicts are cached in fixtures so replay never pays.
 */
import { formatValue, type Judge, type JudgeRequest, type JudgeVerdict, stableJson } from "@viewportai/core";
import { ViewportEvalsError } from "../errors.js";

export type { Judge, JudgeRequest, JudgeVerdict };

export interface LlmJudgeOptions {
  /** Send a prompt to your model and return its text. */
  complete: (prompt: string, request: JudgeRequest) => string | Promise<string>;
  /** Override the prompt. Default: `judgePrompt`. */
  prompt?: (request: JudgeRequest) => string;
}

/** The default grading prompt: rubric, value, and a strict JSON answer format. */
export function judgePrompt(req: JudgeRequest): string {
  const value = typeof req.value === "string" ? req.value : stableJson(req.value ?? null, { indent: 2 });
  return [
    "You are grading the output of an AI agent against a rubric. Be strict and literal.",
    "",
    "<rubric>",
    req.rubric,
    "</rubric>",
    "",
    "<value>",
    value,
    "</value>",
    "",
    'Answer with one JSON object and nothing else: {"passed": true|false, "score": <number from 0 to 1>, "reason": "<one sentence>"}',
  ].join("\n");
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/**
 * Parse a judge model's answer: the first JSON object in the text (fenced or bare). `passed` may be missing when a
 * score is given; the request's threshold (default 0.5) decides then.
 */
export function parseJudgeAnswer(text: string, threshold?: number): JudgeVerdict {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const candidates = [fenced, text].filter((s): s is string => s !== undefined);
  for (const c of candidates) {
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(c.slice(start, end + 1));
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object") continue;
    const o = parsed as { passed?: unknown; score?: unknown; reason?: unknown };
    const score = typeof o.score === "number" && Number.isFinite(o.score) ? clamp01(o.score) : undefined;
    const passed =
      typeof o.passed === "boolean" ? o.passed : score !== undefined ? score >= (threshold ?? 0.5) : undefined;
    if (passed === undefined) continue;
    const v: JudgeVerdict = { passed };
    if (score !== undefined) v.score = score;
    if (typeof o.reason === "string") v.reason = o.reason;
    return v;
  }
  throw new ViewportEvalsError(
    "evals.judge_invalid",
    `the judge did not answer with {"passed", "score", "reason"} JSON: ${formatValue(text)}`,
  );
}

/** A judge backed by your own model call. */
export function llmJudge(options: LlmJudgeOptions): Judge {
  const prompt = options.prompt ?? judgePrompt;
  return async (req) => parseJudgeAnswer(await options.complete(prompt(req), req), req.threshold);
}

export type FakeJudgeScript =
  | readonly JudgeVerdict[]
  | ((request: JudgeRequest) => JudgeVerdict | Promise<JudgeVerdict>);

export interface FakeJudge extends Judge {
  /** Every request the judge received, in order. */
  readonly requests: readonly JudgeRequest[];
}

/**
 * A deterministic judge for tests: verdicts consumed in order, or a function. Running past the end of a list
 * throws `evals.script_exhausted` naming the rubric.
 */
export function fakeJudge(script: FakeJudgeScript = [{ passed: true, score: 1 }]): FakeJudge {
  const requests: JudgeRequest[] = [];
  let next = 0;
  const judge = async (req: JudgeRequest): Promise<JudgeVerdict> => {
    requests.push(req);
    if (typeof script === "function") return script(req);
    const v = script[next++];
    if (v === undefined) {
      throw new ViewportEvalsError(
        "evals.script_exhausted",
        `fakeJudge has no verdict left for rubric ${formatValue(req.rubric)} (${script.length} scripted)`,
      );
    }
    return { ...v };
  };
  return Object.assign(judge, { requests }) as FakeJudge;
}
