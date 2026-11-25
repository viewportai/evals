/**
 * `Trace`: a captured Trajectory plus the query helpers in-code tests use. It exposes every Trajectory field and
 * answers "what did the agent do" questions through the same engine YAML cases use, so code and YAML assertions
 * cannot drift (DESIGN 3, 8).
 */
import {
  type AgentEvent,
  type ApprovalEvent,
  compileMatcher,
  type ErrorInfo,
  type Event,
  type Matcher,
  type ModelCallEvent,
  type SkillLoadEvent,
  SpecError,
  type ToolCallEvent,
  type Trajectory,
} from "@viewportai/core";
import type { Expect } from "../case/types.js";
import { expectIssues } from "../case/validate.js";
import { ViewportEvalsError } from "../errors.js";
import { type AssertionResult, type EvalContext, evaluate } from "../expect/evaluate.js";
import { msg } from "../messages.js";
import { DEFAULT_PRICES, type PriceTable, trajectoryCost } from "../pricing.js";
import { eventsOf, latencyMs, loadedSkills, modelCalls, tokenTotals, toolCalls, within } from "../trajectory.js";

/** Aggregate usage. `cost_usd` throws `evals.unpriced_model` rather than return a wrong number. */
export interface TraceUsage {
  readonly tokens: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd: number;
}

/** The outcome of `t.meets(...)`: passed, every assertion, and a readable explanation. */
export interface Check {
  readonly passed: boolean;
  readonly assertions: readonly AssertionResult[];
  /** Failed assertions, one per line (`name: message`), or `passed`. */
  readonly message: string;
}

export interface TraceViewOptions {
  prices?: PriceTable;
  judge?: EvalContext["judge"];
  /** Allow `called()` on a trajectory that captured nothing. */
  allowEmpty?: boolean;
}

const explain = (assertions: readonly AssertionResult[]): string => {
  const bad = assertions.filter((a) => !a.passed);
  return bad.length ? bad.map((a) => `${a.name}: ${a.message}`).join("\n") : "passed";
};

export class Trace<T = unknown> {
  readonly #t: Trajectory;
  readonly #options: TraceViewOptions;
  readonly #result: T | undefined;

  /** The price table cost assertions use: the bundled table merged with `trace({ pricing })`. */
  get prices(): PriceTable {
    return this.#options.prices ?? DEFAULT_PRICES;
  }

  constructor(trajectory: Trajectory, options: TraceViewOptions = {}, result?: T) {
    this.#t = trajectory;
    this.#options = options;
    this.#result = result;
  }

  /** The traced function's return value (TS) or the framework-reported output. */
  get output(): T {
    return (this.#result ?? this.#t.output) as T;
  }
  get error(): ErrorInfo | undefined {
    return this.#t.error ?? undefined;
  }
  get events(): readonly Event[] {
    return this.#t.events;
  }
  get id(): string | undefined {
    return this.#t.id;
  }
  get input(): unknown {
    return this.#t.input;
  }
  /** Wall clock of the traced call. */
  get latency_ms(): number {
    return latencyMs(this.#t);
  }

  /** Every tool call, in completion order. */
  get toolCalls(): ToolCallEvent[] {
    return toolCalls(this.#t);
  }
  get toolNames(): string[] {
    return this.toolCalls.map((c) => c.tool_name);
  }
  get modelCalls(): ModelCallEvent[] {
    return modelCalls(this.#t);
  }
  get approvals(): ApprovalEvent[] {
    return eventsOf(this.#t, "approval");
  }
  /** Skills that actually loaded. */
  get skills(): SkillLoadEvent[] {
    return loadedSkills(this.#t);
  }
  get agents(): AgentEvent[] {
    return eventsOf(this.#t, "agent");
  }

  get usage(): TraceUsage {
    const totals = tokenTotals(this.#t);
    const prices = this.#options.prices ?? DEFAULT_PRICES;
    const t = this.#t;
    return {
      ...totals,
      get cost_usd(): number {
        const cost = trajectoryCost(t, prices);
        if (cost.unpriced.length) {
          throw new ViewportEvalsError(
            "evals.unpriced_model",
            msg("budget.unpriced", { names: cost.unpriced.join(", ") }),
          );
        }
        return cost.usd;
      },
    };
  }

  /** Calls to one tool. */
  calls(tool: string): ToolCallEvent[] {
    return this.toolCalls.filter((c) => c.tool_name === tool);
  }

  /**
   * Whether `tool` was called with arguments matching `args` (a Matcher; plain objects match partially).
   * Throws `evals.nothing_captured` when nothing was captured, so `expect(t.called("x")).toBe(false)` can never pass
   * by accident.
   */
  called(tool: string, args?: Matcher): boolean {
    this.#guard();
    const calls = this.calls(tool);
    if (args === undefined) return calls.length > 0;
    const m = compileMatcher(args, { at: "args" });
    return calls.some((c) => m.match(c.args).passed);
  }

  /** Evaluate a full Expect block (the YAML `expect:` shape) against this trace. */
  async meets(expect: Expect): Promise<Check> {
    const issues = expectIssues(expect);
    if (issues.length) throw new SpecError(issues, { code: "evals.case_invalid", subject: "expect" });
    const ctx: EvalContext = { prices: this.#options.prices ?? DEFAULT_PRICES };
    if (this.#options.judge) ctx.judge = this.#options.judge;
    const assertions = await evaluate(expect, this.#t, ctx);
    return { passed: assertions.every((a) => a.passed), assertions, message: explain(assertions) };
  }

  /** The part of the trace produced under agent `name` (its descendant events, its last output and error). */
  within(name: string): Trace {
    return new Trace(within(this.#t, name), this.#options);
  }

  /** The plain trajectory (trajectory/v1). */
  toTrajectory(): Trajectory {
    return this.#t;
  }

  toJSON(): Trajectory {
    return this.#t;
  }

  #guard(): void {
    if (this.#options.allowEmpty) return;
    if (this.#t.events.some((e) => e.type === "model_call" || e.type === "tool_call")) return;
    throw new ViewportEvalsError(
      "evals.nothing_captured",
      msg("verdict.nothing_captured", { hint: " Wrap your client, install an adapter, or pass allowEmpty: true." }),
    );
  }
}
