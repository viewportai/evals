/**
 * Viewport expectations inside Promptfoo: a JavaScript assertion that runs a YAML `expect` block (tools, arguments,
 * budgets, invariants, output, plugins) on a test's output, so a Promptfoo suite can check what an agent did.
 *
 * ```yaml
 * # promptfooconfig.yaml
 * tests:
 *   - vars: { question: "My kettle arrived cracked" }
 *     assert:
 *       - type: javascript
 *         value: file://node_modules/@viewportai/evals/dist/promptfoo/index.js
 *         config:
 *           expect: { tools: [lookup_order, issue_refund], budget: { cost_usd: 0.02 } }
 * ```
 *
 * In code, `viewportAssertion(expect)` returns the assertion function (`assert: [{ type: "javascript", value }]`).
 *
 * The run checked is, in order: the output when it is a Viewport trajectory (`{ events: [...] }`, the JSON of a
 * `trace()`), `metadata.viewportTrajectory` on the provider response, the GenAI spans of Promptfoo's trace (when
 * tracing is on), or just the output (only `output` expectations can hold then). The result is a Promptfoo
 * GradingResult: `pass` when every assertion holds, `score` the fraction that hold, one component per assertion.
 */
import type { Trajectory } from "@viewportai/core";
import type { Expect } from "../case/types.js";
import { expectIssues } from "../case/validate.js";
import { ViewportEvalsError } from "../errors.js";
import { type AssertionPlugin, type AssertionResult, evaluate } from "../expect/evaluate.js";
import { type SpanRecord, trajectoriesFromSpans } from "../otel/index.js";
import { type ModelPrice, mergePrices } from "../pricing.js";
import { isPlainObject } from "../util.js";

/** The parts of Promptfoo's assertion context this reads (structural: no dependency on promptfoo). */
export interface PromptfooAssertionContext {
  config?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  providerResponse?: { metadata?: Record<string, unknown> } | undefined;
  trace?: {
    traceId: string;
    spans: Array<{
      spanId: string;
      parentSpanId?: string;
      name: string;
      startTime: number;
      endTime?: number;
      attributes?: Record<string, unknown>;
      statusCode?: number;
      statusMessage?: string;
    }>;
  };
}

/** Promptfoo's GradingResult. */
export interface PromptfooGradingResult {
  pass: boolean;
  score: number;
  reason: string;
  componentResults?: PromptfooGradingResult[];
}

export interface ViewportAssertionOptions {
  /** Assertion plugins for `use:`. */
  assertions?: Readonly<Record<string, AssertionPlugin>>;
  /** Prices merged over the bundled table, for cost budgets. */
  pricing?: Record<string, ModelPrice>;
}

const isTrajectory = (v: unknown): v is Trajectory => isPlainObject(v) && Array.isArray(v.events);

/** Promptfoo span times may be epoch milliseconds or nanoseconds. */
const ms = (t: number): number => (t > 1e14 ? t / 1e6 : t);

/** The run to check, from Promptfoo's output and context (see the module comment for the order). */
export function trajectoryOf(output: unknown, context: PromptfooAssertionContext = {}): Trajectory {
  let value = output;
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      value = output;
    }
  }
  if (isTrajectory(value)) return value;
  const meta = context.metadata ?? context.providerResponse?.metadata;
  if (isTrajectory(meta?.viewportTrajectory)) return meta.viewportTrajectory;
  const spans = context.trace?.spans ?? [];
  if (spans.length) {
    const records: SpanRecord[] = spans.map((s) => ({
      spanId: s.spanId,
      ...(s.parentSpanId ? { parentId: s.parentSpanId } : {}),
      traceId: context.trace?.traceId ?? "",
      name: s.name,
      attributes: s.attributes ?? {},
      startMs: ms(s.startTime),
      endMs: ms(s.endTime ?? s.startTime),
      ...(s.statusCode === 2 ? { error: { message: s.statusMessage ?? "error" } } : {}),
    }));
    const found = trajectoriesFromSpans(records)[0]?.trajectory;
    if (found) return { ...found, output };
  }
  return { events: [], output } as unknown as Trajectory;
}

const grading = (assertions: readonly AssertionResult[]): PromptfooGradingResult => {
  const failed = assertions.filter((a) => !a.passed);
  return {
    pass: failed.length === 0,
    score: assertions.length ? (assertions.length - failed.length) / assertions.length : 1,
    reason: failed.length ? failed.map((a) => `${a.name}: ${a.message}`).join("\n") : "passed",
    componentResults: assertions.map((a) => ({
      pass: a.passed,
      score: a.passed ? 1 : 0,
      reason: `${a.name}: ${a.message}`,
    })),
  };
};

/** A Promptfoo assertion function that checks `expect` (validated now; an invalid block throws). */
export function viewportAssertion(
  expect: Expect,
  options: ViewportAssertionOptions = {},
): (output: unknown, context?: PromptfooAssertionContext) => Promise<PromptfooGradingResult> {
  const issues = expectIssues(expect);
  if (issues.length)
    throw new ViewportEvalsError(
      "evals.case_invalid",
      `invalid expect: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  return async (output, context = {}) =>
    grading(
      await evaluate(expect, trajectoryOf(output, context), {
        prices: mergePrices(options.pricing),
        ...(options.assertions ? { plugins: options.assertions } : {}),
      }),
    );
}

/** The file assertion: `value: file://.../promptfoo/index.js` with `config: { expect: {...} }`. */
export default async function assertion(
  output: unknown,
  context: PromptfooAssertionContext = {},
): Promise<PromptfooGradingResult> {
  const expect = context.config?.expect;
  if (!isPlainObject(expect))
    throw new ViewportEvalsError("evals.case_invalid", "set config.expect on the assertion to a Viewport expect block");
  return viewportAssertion(expect as Expect)(output, context);
}
