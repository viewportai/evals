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
  type SpecIssue,
  type ToolCallEvent,
  type Trajectory,
} from "@viewportai/core";
import type { Expect } from "../case/types.js";
import { expectIssues } from "../case/validate.js";
import { type TrajectoryDiff, type TrajectoryDiffOptions, trajectoryDiff } from "../diff/index.js";
import { ViewportEvalsError } from "../errors.js";
import { type AssertionPlugin, type AssertionResult, type EvalContext, evaluate } from "../expect/evaluate.js";
import { nameMatches } from "../expect/sequence.js";
import { assertInvariants, findViolations } from "../invariants/evaluate.js";
import { invariantList, resolveExpectInvariants } from "../invariants/load.js";
import type { Invariant, Violation } from "../invariants/types.js";
import { msg } from "../messages.js";
import { DEFAULT_PRICES, type PriceTable, trajectoryCost } from "../pricing.js";
import {
  approvalRequests,
  eventsOf,
  gatedEvents,
  latencyMs,
  loadedSkills,
  modelCalls,
  tokenTotals,
  toolCalls,
  within,
} from "../trajectory.js";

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
  /** Failed assertions, one per line (`name: message`), or `passed`; then a `note name: note` line per note. */
  readonly message: string;
}

export interface TraceViewOptions {
  prices?: PriceTable;
  judge?: EvalContext["judge"];
  /** Assertion plugins for `use:` in `meets`. */
  assertions?: Readonly<Record<string, AssertionPlugin>>;
  /** Allow `called()`, `upholds()` and `violations()` on a trajectory that captured nothing. */
  allowEmpty?: boolean;
}

/**
 * Failed assertions (`name: message`), or `passed`, then one `note name: note` line per note, so a passing check
 * that checked nothing (an invariant whose `each` matched no event) says so.
 */
const explain = (assertions: readonly AssertionResult[]): string => {
  const bad = assertions.filter((a) => !a.passed);
  const head = bad.length ? bad.map((a) => `${a.name}: ${a.message}`) : ["passed"];
  const notes = assertions.filter((a) => a.note !== undefined).map((a) => `note ${a.name}: ${a.note}`);
  return [...head, ...notes].join("\n");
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
  /** Human approvals (`decision: ask`), once per approval, each as its latest event. */
  get approvals(): ApprovalEvent[] {
    return approvalRequests(this.#t).map((r) => r.event);
  }
  /** Every policy outcome: each approval event (`allow`, `ask` and `deny` alike). */
  get gated(): ApprovalEvent[] {
    return gatedEvents(this.#t);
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

  /** Calls to one tool, or to every tool a glob names (`"mcp__crm__*"`). */
  calls(tool: string): ToolCallEvent[] {
    return this.toolCalls.filter((c) => nameMatches(tool, c.tool_name));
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
    // `invariants: { file }` is relative to the working directory in code.
    const resolved = { issues: [] as SpecIssue[], warnings: [] as SpecIssue[] };
    const e = resolveExpectInvariants(expect as Record<string, unknown>, "expect", process.cwd(), resolved) as Expect;
    if (resolved.issues.length) throw new SpecError(resolved.issues, { code: "evals.case_invalid", subject: "expect" });
    expect = e;
    const ctx: EvalContext = { prices: this.#options.prices ?? DEFAULT_PRICES };
    if (this.#options.judge) ctx.judge = this.#options.judge;
    if (this.#options.assertions) ctx.plugins = this.#options.assertions;
    const assertions = await evaluate(expect, this.#t, ctx);
    return { passed: assertions.every((a) => a.passed), assertions, message: explain(assertions) };
  }

  /**
   * Check invariants (one, or a list, e.g. from `loadInvariantsSync("policies/booking.yaml")`). Pure and sync: no
   * judges. Throws `evals.invariant_invalid` for an invalid document, and `evals.nothing_captured` when nothing was
   * captured, so an empty trace never upholds an invariant by accident. An invariant whose `each` matched no event
   * passes with a note, which `message` shows.
   */
  upholds(invariants: Invariant | readonly Invariant[]): Check {
    const list = invariantList(invariants);
    this.#guard();
    const assertions = assertInvariants(list, this.#t);
    return { passed: assertions.every((a) => a.passed), assertions, message: explain(assertions) };
  }

  /**
   * Every violation of `invariants`, in invariant order then event order. Empty when all hold. Throws
   * `evals.nothing_captured` when nothing was captured.
   */
  violations(invariants: Invariant | readonly Invariant[]): Violation[] {
    const list = invariantList(invariants);
    this.#guard();
    return findViolations(list, this.#t);
  }

  /**
   * What changed against a baseline run (a production trace from `importTraces`, a fixture run, another Trace): tool
   * steps aligned by LCS with argument diffs, the output, and model call, token, cost and latency deltas.
   */
  diff(baseline: Trace | Trajectory, options: Omit<TrajectoryDiffOptions, "prices"> = {}): TrajectoryDiff {
    const b = baseline instanceof Trace ? baseline.toJSON() : baseline;
    return trajectoryDiff(b, this.#t, { ...options, prices: this.prices });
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
