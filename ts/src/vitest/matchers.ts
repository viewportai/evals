/**
 * Vitest matchers over a `Trace` (or a plain trajectory). Every matcher reads through the same engine as YAML
 * cases, supports `.not`, and explains itself on failure.
 */
import { formatRange, inRange, type Range, type Trajectory } from "@viewportai/core";
import type { BudgetExpect, Expect } from "../case/types.js";
import { assertBudget } from "../expect/evaluate.js";
import type { Invariant } from "../invariants/types.js";
import { DEFAULT_PRICES } from "../pricing.js";
import { Trace } from "../trace/view.js";

type Matcher = import("@viewportai/core").Matcher;

export interface ViewportMatchers<R = unknown> {
  /** The trace called `tool`, with arguments matching `args` when given (plain objects match partially). */
  toHaveCalledTool(tool: string, args?: Matcher): R;
  /** The number of model round trips is in `range` (a number means exactly). */
  toHaveModelCalls(range: Range): R;
  /** Tokens, cost and latency are within every limit given. */
  toBeWithinBudget(budget: BudgetExpect): R;
  /** An approval was requested for `tool`. */
  toHaveRequestedApproval(tool: string): R;
  /** Skill `name` loaded. */
  toHaveLoadedSkill(name: string): R;
  /** Every invariant holds (one or a list; `loadInvariantsSync(path)` reads a policy file). */
  toUphold(invariants: Invariant | readonly Invariant[]): R;
  /** Every expectation in an `expect:` block holds. Async: `await expect(t).toMeet({...})`. */
  toMeet(expect: Expect): Promise<R>;
}

interface MatcherResult {
  pass: boolean;
  message: () => string;
}

const isTrajectory = (v: unknown): v is Trajectory =>
  typeof v === "object" && v !== null && Array.isArray((v as { events?: unknown }).events);

function asTrace(received: unknown, matcher: string): Trace {
  if (received instanceof Trace) return received;
  if (isTrajectory(received)) return new Trace(received);
  throw new TypeError(
    `${matcher}: expected a Trace from trace() or a trajectory, got ${received === null ? "null" : typeof received}`,
  );
}

const joinNames = (xs: readonly string[]): string => (xs.length ? xs.join(" > ") : "(none)");

export const viewportMatchers = {
  toHaveCalledTool(received: unknown, tool: string, args?: Matcher): MatcherResult {
    const t = asTrace(received, "toHaveCalledTool");
    const pass = t.called(tool, args);
    const what = args === undefined ? tool : `${tool} with ${JSON.stringify(args)}`;
    return {
      pass,
      message: () =>
        pass
          ? `expected no call to ${what}; tools: ${joinNames(t.toolNames)}`
          : `expected a call to ${what}; tools: ${joinNames(t.toolNames)}${
              args !== undefined && t.calls(tool).length
                ? `\ncalls to ${tool}: ${t
                    .calls(tool)
                    .map((c) => JSON.stringify(c.args))
                    .join(", ")}`
                : ""
            }`,
    };
  },

  toHaveModelCalls(received: unknown, range: Range): MatcherResult {
    const n = asTrace(received, "toHaveModelCalls").modelCalls.length;
    const pass = inRange(n, range);
    return { pass, message: () => `expected ${pass ? "not " : ""}${formatRange(range)} model calls; got ${n}` };
  },

  toBeWithinBudget(received: unknown, budget: BudgetExpect): MatcherResult {
    const t = asTrace(received, "toBeWithinBudget");
    const results = assertBudget(budget, t.toTrajectory(), { prices: t.prices });
    const pass = results.every((r) => r.passed);
    return {
      pass,
      message: () =>
        pass
          ? `expected to exceed the budget; ${results.map((r) => `${r.name}: ${r.message}`).join("; ")}`
          : results
              .filter((r) => !r.passed)
              .map((r) => `${r.name}: ${r.message}`)
              .join("\n"),
    };
  },

  toHaveRequestedApproval(received: unknown, tool: string): MatcherResult {
    const approvals = asTrace(received, "toHaveRequestedApproval").approvals.map((a) => String(a.tool_name));
    const pass = approvals.includes(tool);
    return {
      pass,
      message: () => `expected ${pass ? "no " : "an "}approval for ${tool}; approvals: ${joinNames(approvals)}`,
    };
  },

  toHaveLoadedSkill(received: unknown, name: string): MatcherResult {
    const skills = asTrace(received, "toHaveLoadedSkill").skills.map((s) => s.skill);
    const pass = skills.includes(name);
    return { pass, message: () => `expected skill ${name} ${pass ? "not " : ""}to load; loaded: ${joinNames(skills)}` };
  },

  toUphold(received: unknown, invariants: Invariant | readonly Invariant[]): MatcherResult {
    const check = asTrace(received, "toUphold").upholds(invariants);
    return {
      pass: check.passed,
      message: () =>
        check.passed
          ? [
              `expected a violation, but every invariant held: ${check.assertions.map((a) => a.name).join(", ")}`,
              ...check.message.split("\n").filter((line) => line.startsWith("note ")),
            ].join("\n")
          : check.message,
    };
  },

  async toMeet(received: unknown, expect: Expect): Promise<MatcherResult> {
    const check = await asTrace(received, "toMeet").meets(expect);
    return {
      pass: check.passed,
      message: () => (check.passed ? "expected the expectations to fail, but every one passed" : check.message),
    };
  },
};
