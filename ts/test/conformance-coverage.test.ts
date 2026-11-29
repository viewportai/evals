/**
 * DESIGN 7.3 coverage rule: every expect key has a passing and a failing vector, every evaluation and runner error
 * code has a vector, and every catalog message is rendered by some vector. A new key or message without a vector
 * fails here, so the cross-language contract cannot silently shrink.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runConformance } from "../src/conformance.js";
import { MESSAGES } from "../src/generated/spec.js";

const outputs = await runConformance(join(import.meta.dirname, "..", "..", "spec", "conformance"));

interface Assertion {
  name: string;
  passed: boolean;
  message: string;
  note?: string;
}
interface VerdictOut {
  runs?: Array<{ assertions: Assertion[] }>;
  error?: { code: string; message: string };
}
const verdicts: VerdictOut[] = outputs.flatMap((o) => {
  const out = o.output as { verdict?: VerdictOut; runs?: unknown };
  if (out.verdict) return [out.verdict];
  if (out.runs) return [out as VerdictOut];
  return [];
});
const assertions = verdicts.flatMap((v) => (v.runs ?? []).flatMap((r) => r.assertions));

/** The assertion-name prefix each expect key produces. */
const KEYS: Record<string, RegExp> = {
  ...Object.fromEntries(
    ["called", "not_called", "in_order", "exactly", "unordered", "only", "first", "last", "count", "no_errors"].map(
      (k) => [`tools.${k}`, new RegExp(`^tools\\.${k}$`)],
    ),
  ),
  "tools.counts": /^tools\.counts\./,
  "tools.calls": /^tools\.calls\[\d+\]/,
  model_calls: /^model_calls$/,
  ...Object.fromEntries(
    ["tokens", "input_tokens", "output_tokens", "cost_usd", "latency_ms"].map((k) => [
      `budget.${k}`,
      new RegExp(`^budget\\.${k}$`),
    ]),
  ),
  output: /^output(\[\d+\])?$/,
  error: /^error$/,
  "approvals.called": /^approvals\.called$/,
  "approvals.not_called": /^approvals\.not_called$/,
  "approvals.status": /^approvals\.status\./,
  "approvals.before_side_effect": /^approvals\.before_side_effect$/,
  "gated.called": /^gated\.called$/,
  "gated.not_called": /^gated\.not_called$/,
  "gated.status": /^gated\.status\./,
  "gated.decision": /^gated\.decision\./,
  "skills.called": /^skills\.called$/,
  "skills.not_called": /^skills\.not_called$/,
  "skills.tokens": /^skills\.tokens$/,
  "agents.called": /^agents\.called$/,
  "agents.exactly": /^agents\.exactly$/,
  "agents.within": /^agents\.within\./,
  "handoffs.called": /^handoffs\.called$/,
  "handoffs.exactly": /^handoffs\.exactly$/,
  events: /^events\[\d+\]/,
  invariants: /^invariants\./,
  use: /^use:/,
};

const ERROR_CODES = [
  "evals.fixture_missing",
  "evals.fixture_stale",
  "evals.nothing_captured",
  "evals.judgment_missing",
  "evals.agent_not_found",
  "evals.plugin_not_found",
];

/** Messages no verdict renders: rendered by repeat()/reporters, used only as slots, or needing live HTTP. */
const EXEMPT_MESSAGES = new Set([
  "verdict.runs_summary",
  "budget.tokens.unit",
  "budget.latency.unit",
  "verdict.recording_miss",
  // Needs a live connection attempt; ts/test/replay/egress.test.ts and python/tests/test_egress.py render it.
  "verdict.replay_blocked",
  // The loader rejects an undeclared world, so only in-code evaluation (`t.meets`) can render it.
  "world.undeclared",
]);

/** Full messages match anchored; `*.part.*` fragments (rendered only as slots) must appear inside some message. */
const templateRegex = (t: string, code = ""): RegExp => {
  const body = t
    .split(/\{\w+\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s\\S]*?");
  return code.includes(".part.") ? new RegExp(body) : new RegExp(`^${body}$`);
};

describe("conformance coverage (DESIGN 7.3)", () => {
  for (const [key, re] of Object.entries(KEYS)) {
    it(`${key} has a passing and a failing vector`, () => {
      const mine = assertions.filter((a) => re.test(a.name));
      expect({ key, pass: mine.some((a) => a.passed), fail: mine.some((a) => !a.passed) }).toEqual({
        key,
        pass: true,
        fail: true,
      });
    });
  }
  it("every runner error code has a vector", () => {
    const seen = new Set(verdicts.map((v) => v.error?.code).filter(Boolean));
    expect(ERROR_CODES.filter((c) => !seen.has(c))).toEqual([]);
  });
  it("every catalog message is rendered by some vector", () => {
    const texts = [
      ...assertions.map((a) => a.message),
      ...assertions.map((a) => a.note).filter((n): n is string => !!n),
      ...verdicts.map((v) => v.error?.message).filter((m): m is string => !!m),
    ];
    const missing = Object.entries(MESSAGES)
      .filter(([code]) => !EXEMPT_MESSAGES.has(code))
      .filter(([code, template]) => !texts.some((t) => templateRegex(template, code).test(t)))
      .map(([code]) => code);
    expect(missing).toEqual([]);
  });
  it("load, fixture and verdict vectors all exist", () => {
    for (const prefix of ["verdicts/", "runner/", "load/valid/", "load/invalid/", "fixtures/"]) {
      expect(
        outputs.some((o) => o.id.startsWith(prefix)),
        prefix,
      ).toBe(true);
    }
  });
});
