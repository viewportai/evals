import type { Report, RunResult, Verdict } from "../../src/run/runner.js";

export const stats = {
  tools: ["lookup_order", "issue_refund"],
  model_calls: 3,
  tokens: 955,
  cost_usd: 0.0041,
  latency_ms: 900,
};

export const run = (passed: boolean, failed: Array<[string, string]> = []): RunResult => ({
  passed,
  retries: 0,
  recorded: false,
  assertions: [
    { name: "tools.called", passed: true, message: "all present: lookup_order" },
    ...failed.map(([name, message]) => ({ name, passed: false, message })),
  ],
  stats,
  trajectory: { events: [] },
});

const base = {
  file: "evals/refunds.yaml",
  tags: [],
  mode: "replay" as const,
  passes: 1,
  required: 1,
  total: 1,
  duration_ms: 3,
};

export const verdicts: Verdict[] = [
  { ...base, id: "refund-happy-path", status: "pass", runs: [run(true)] },
  {
    ...base,
    id: "refund-over-limit",
    status: "fail",
    passes: 0,
    duration_ms: 12,
    runs: [run(false, [["tools.calls[0](issue_refund)", "args.amount: expected <= 100, got 142.5"]])],
  },
  {
    ...base,
    id: "flaky",
    status: "fail",
    passes: 3,
    required: 4,
    total: 5,
    runs: [run(true), run(false, [["output", "missing R-1001"]]), run(true), run(false, [["output", "x"]]), run(true)],
  },
  {
    ...base,
    id: "no-fixture",
    status: "error",
    passes: 0,
    runs: [],
    error: { code: "evals.fixture_missing", message: "no fixture at evals/__fixtures__/no-fixture.fixture.json" },
  },
  { ...base, id: "later", status: "skip", required: 0, passes: 0, runs: [], reason: "upstream outage" },
  { ...base, id: "known", status: "xfail", passes: 0, runs: [run(false, [["output", "nope"]])], reason: "known: #31" },
  { ...base, id: "fixed", status: "xpass", runs: [run(true)], reason: "known: #32" },
];

export const report = (vs: Verdict[] = verdicts, recorded = 0): Report => {
  const counts = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  for (const v of vs) counts[v.status]++;
  return {
    $schema: "https://getviewport.com/schemas/evals/report/v1.json",
    tool: { package: "@viewportai/evals", version: "0.1.0", language: "typescript" },
    mode: "replay",
    counts,
    ok: counts.fail + counts.error + counts.xpass === 0,
    recorded,
    blocked: 0,
    verdicts: vs,
    duration_ms: 40,
  };
};

export const sink = () => {
  const chunks: string[] = [];
  return { out: { write: (s: string) => chunks.push(s) }, text: () => chunks.join("") };
};
