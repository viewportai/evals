import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { emit } from "@viewportai/core";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { loadCasesSync } from "../../src/case/files.js";
import type { LoadedCase } from "../../src/case/load.js";
import { resolveConfig } from "../../src/config.js";
import {
  caseDirName,
  isResultsPath,
  LOCK_FILE,
  ResultsWriter,
  readRunsIndex,
  reindex,
  resultsEnabled,
  resultsReporter,
  upsertRun,
  withLock,
} from "../../src/report/results/index.js";
import { writeRunsIndex } from "../../src/report/results/indexes.js";
import { runCases } from "../../src/run/runner.js";
import { cli, project } from "../cli/helpers.js";

const root = join(import.meta.dirname, "..", "..", "..");
const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const s of ["matcher", "range"]) ajv.addSchema(json(join(root, "../core/spec/schemas", s, "v1.json")));
for (const s of ["verdict", "report", "run", "index", "world", "invariants", "trajectory_diff"])
  ajv.addSchema(json(join(root, "spec/schemas/evals", s, "v1.json")));

function json(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function valid(name: string, doc: unknown): void {
  const check = ajv.getSchema(`https://getviewport.com/schemas/evals/${name}/v1.json`);
  if (!check) throw new Error(`no schema ${name}`);
  expect(check(doc) ? [] : check.errors).toEqual([]);
}

const lines = (path: string): Record<string, unknown>[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** A shop agent: one model call, then per `r:<order>` word an issue_refund call and the world change it made. */
export const SHOP_CONFIG = `const T = "https://getviewport.com/schemas/trajectory/v1.json";
export default {
  evals: {
    agent: ({ prompt }) => {
      const orders = prompt.split(" ").filter((w) => w.startsWith("r:")).map((w) => w.slice(2));
      const events = [{ type: "model_call", model: "toy", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.001 } }];
      orders.forEach((order, i) => {
        events.push({ id: "evt_call_" + i, type: "tool_call", tool_name: "issue_refund", args: { order_id: order } });
        events.push({
          id: "evt_world_" + i, type: "world_change", parent_id: "evt_call_" + i, world: "shop",
          changes: [{ op: "add", path: "$.refunds['" + order + "-" + i + "']", after: { order_id: order } }],
        });
      });
      return { $schema: T, output: "refunded " + orders.join(","), events };
    },
    pricing: { toy: { input: 1, output: 1 } },
  },
};
`;

export const SHOP_SUITE = `defaults:
  expect:
    invariants:
      - name: one refund per order
        each: { tool: issue_refund }
        limit: { max: 1, by: $.args.order_id }
cases:
  - id: refund-once
    tags: [golden]
    input: "r:A-1"
    expect:
      tools: [issue_refund]
  - id: refund-twice
    input: "r:A-1 r:A-1"
  - id: no-world
    input: "hello"
    allow_empty: true
`;

const runsDir = (dir: string) => join(dir, ".viewport/evals/runs");
const onlyRun = (dir: string): string => {
  const runs = readdirSync(runsDir(dir)).filter((n) => n.startsWith("evr_"));
  expect(runs).toHaveLength(1);
  return join(runsDir(dir), runs[0] as string);
};

describe("results directory", () => {
  it("runCases drives reporters and writes results like the CLI, with the project's config by default", async () => {
    // Dogfood finding 7: runCases never called onRunStart, onCaseDone or onRunEnd, so run.json stayed "running".
    const dir = project({ "viewport.config.mjs": SHOP_CONFIG, "evals/shop.yaml": SHOP_SUITE });
    const seen: string[] = [];
    const spy = {
      name: "spy",
      onRunStart: (i: { mode: string; cases: number }) => void seen.push(`start:${i.mode}:${i.cases}`),
      onCaseStart: (lc: LoadedCase) => void seen.push(`case:${lc.case.id}`),
      onCaseDone: async (v: { id: string }) => {
        await new Promise((r) => setTimeout(r, 1));
        seen.push(`done:${v.id}`);
      },
      onRunEnd: (r: { ok: boolean }) => void seen.push(`end:${r.ok}`),
    };
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const report = await runCases(loadCasesSync(["evals/*.yaml"], { cwd: dir }), {
        mode: "live",
        concurrency: 1,
        reporters: [spy],
        results: true,
      });
      expect(report.ok).toBe(false);
    } finally {
      process.chdir(cwd);
    }
    // Async onCaseDone hooks run in verdict order and all finish before onRunEnd, as in viewport-evals run.
    const ids = ["refund-once", "refund-twice", "no-world"];
    expect(seen[0]).toBe("start:live:3");
    expect(seen.filter((s) => s.startsWith("case:"))).toEqual(ids.map((c) => `case:${c}`));
    expect(seen.filter((s) => s.startsWith("done:"))).toEqual(ids.map((c) => `done:${c}`));
    expect(seen.at(-1)).toBe("end:false");
    const run = onlyRun(dir);
    const runDoc = json(join(run, "run.json"));
    valid("run", runDoc);
    expect(runDoc).toMatchObject({ status: "failed", counts: { pass: 2 }, config: { file: "viewport.config.mjs" } });
    const twice = join(run, "cases", "refund-twice");
    expect(json(join(twice, "verdict.json")).status).toBe("fail");
    expect(existsSync(join(twice, "attempt-1.world.json"))).toBe(true);
    expect(existsSync(join(twice, "attempt-1.invariants.json"))).toBe(true);
  });

  it("runCases takes a results directory and leaves results off unless asked", async () => {
    const dir = project({ "evals/shop.yaml": SHOP_SUITE });
    const config = resolveConfig(
      { agent: () => ({ $schema: "https://getviewport.com/schemas/trajectory/v1.json", events: [] }) },
      dir,
    );
    const cases = loadCasesSync(["evals/*.yaml"], { cwd: dir });
    await runCases(cases, { config, mode: "live", results: join(dir, "elsewhere") });
    const [run] = readdirSync(join(dir, "elsewhere")).filter((n) => n.startsWith("evr_"));
    expect(json(join(dir, "elsewhere", run as string, "run.json")).status).toBe("failed");
    await runCases(cases, { config, mode: "live" });
    expect(existsSync(runsDir(dir))).toBe(false);
  });

  it("runCases marks the results run interrupted when a reporter throws", async () => {
    const dir = project({ "evals/shop.yaml": SHOP_SUITE });
    const config = resolveConfig({ agent: () => "x" }, dir);
    const boom = {
      name: "boom",
      onCaseDone: () => {
        throw new Error("reporter broke");
      },
    };
    await expect(
      runCases(loadCasesSync(["evals/*.yaml"], { cwd: dir }), {
        config,
        mode: "live",
        concurrency: 1,
        reporters: [boom],
        results: true,
      }),
    ).rejects.toThrow("reporter broke");
    expect(json(join(onlyRun(dir), "run.json")).status).toBe("interrupted");
  });

  it("writes the whole layout during viewport-evals run", async () => {
    const dir = project({ "viewport.config.mjs": SHOP_CONFIG, "evals/shop.yaml": SHOP_SUITE });
    const r = await cli(["run", "--mode", "live", "--tenant", "acme"], dir);
    expect(r.code).toBe(1);
    const run = onlyRun(dir);
    const id = basename(run);

    const runDoc = json(join(run, "run.json"));
    valid("run", runDoc);
    expect(runDoc).toMatchObject({
      id,
      status: "failed",
      mode: "live",
      ok: false,
      tenant: "acme",
      cases: 3,
      counts: { pass: 2, fail: 1 },
      report: "report.json",
      tool: { package: "@viewportai/evals", language: "typescript" },
      config: { file: "viewport.config.mjs" },
    });
    expect(runDoc.config).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    valid("report", json(join(run, "report.json")));

    const runs = json(join(runsDir(dir), "index.json"));
    valid("index", runs);
    expect(runs).toMatchObject({ kind: "runs", page: 0, pages: 1 });
    expect(runs.items).toEqual([
      expect.objectContaining({ id, path: `${id}/run.json`, status: "failed", tenant: "acme" }),
    ]);

    const cases = json(join(run, "index.json"));
    valid("index", cases);
    expect((cases.items as Record<string, unknown>[]).map((c) => [c.id, c.status, c.verdict])).toEqual([
      ["refund-once", "pass", "cases/refund-once/verdict.json"],
      ["refund-twice", "fail", "cases/refund-twice/verdict.json"],
      ["no-world", "pass", "cases/no-world/verdict.json"],
    ]);
    expect((cases.items as Record<string, unknown>[])[0]).toMatchObject({
      file: "evals/shop.yaml",
      tags: ["golden"],
      duration_ms: expect.any(Number),
    });

    const twice = join(run, "cases/refund-twice");
    const verdict = json(join(twice, "verdict.json"));
    valid("verdict", verdict);
    expect(verdict).not.toHaveProperty("duration_ms");
    expect((verdict.runs as Array<{ stats: object }>)[0]?.stats).not.toHaveProperty("latency_ms");
    expect(verdict.file).toBe("evals/shop.yaml");

    const attempts = json(join(twice, "index.json"));
    valid("index", attempts);
    expect(attempts.items).toEqual([
      {
        n: 1,
        status: "failed",
        retries: 0,
        latency_ms: expect.any(Number),
        trajectory: "attempt-1.trajectory.jsonl",
        world: "attempt-1.world.json",
        invariants: "attempt-1.invariants.json",
      },
    ]);

    const traj = lines(join(twice, "attempt-1.trajectory.jsonl"));
    expect(traj[0]).toMatchObject({
      $schema: "https://getviewport.com/schemas/trajectory/v1.json",
      output: "refunded A-1,A-1",
    });
    expect(traj[0]).not.toHaveProperty("events");
    expect(traj.slice(1).map((e) => e.type)).toEqual([
      "model_call",
      "tool_call",
      "world_change",
      "tool_call",
      "world_change",
    ]);

    const world = json(join(twice, "attempt-1.world.json"));
    valid("world", world);
    expect(world.worlds).toEqual({
      shop: {
        changes: [
          { op: "add", path: "$.refunds['A-1-0']", after: { order_id: "A-1" }, event: 2, tool_call: 1 },
          { op: "add", path: "$.refunds['A-1-1']", after: { order_id: "A-1" }, event: 4, tool_call: 3 },
        ],
      },
    });

    const inv = json(join(twice, "attempt-1.invariants.json"));
    valid("invariants", inv);
    expect(inv.results).toEqual([
      {
        name: "one refund per order",
        passed: false,
        message: expect.stringContaining("events[3]"),
        violations: [{ event: 3, message: expect.any(String), turn: 0 }],
      },
    ]);

    // No world touched: no world file. Invariants still checked (and pass).
    expect(existsSync(join(run, "cases/no-world/attempt-1.world.json"))).toBe(false);
    expect(json(join(run, "cases/no-world/attempt-1.invariants.json"))).toMatchObject({
      results: [{ passed: true, violations: [] }],
    });

    // Nothing but the layout (and no temp or lock files left behind).
    const all: string[] = [];
    const walk = (d: string, rel = ""): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(d, e.name), p);
        else all.push(p);
      }
    };
    walk(runsDir(dir));
    expect(all.filter((p) => !isResultsPath(p))).toEqual([]);
  });

  it("is on locally, off under CI unless --results, and honours the env dir", async () => {
    const dir = project({ "viewport.config.mjs": SHOP_CONFIG, "evals/a.yaml": "input: r:A-1\n" });
    await cli(["run", "--mode", "live"], dir, { env: { CI: "true" } });
    expect(existsSync(runsDir(dir))).toBe(false);
    await cli(["run", "--mode", "live", "--no-results"], dir);
    expect(existsSync(runsDir(dir))).toBe(false);
    await cli(["run", "--mode", "live", "--results"], dir, {
      env: { CI: "true", VIEWPORT_EVALS_RESULTS_DIR: "out/r" },
    });
    expect(readdirSync(join(dir, "out/r")).filter((n) => n.startsWith("evr_"))).toHaveLength(1);
    expect((await cli(["run", "--results", "--no-results"], dir)).err).toMatch(/contradict/);
    expect(resultsEnabled(undefined, {})).toBe(true);
    expect(resultsEnabled(undefined, { CI: "1" })).toBe(false);
    expect(resultsEnabled(undefined, { CI: "False" })).toBe(true);
    expect(resultsEnabled(true, { CI: "1" })).toBe(true);
  });

  it("takes resultsDir from the config, relative to the config file", async () => {
    const dir = project({
      "viewport.config.mjs": SHOP_CONFIG.replace("pricing:", 'resultsDir: "custom/runs",\n    pricing:'),
      "evals/a.yaml": "input: r:A-1\n",
    });
    await cli(["run", "--mode", "live"], dir);
    expect(readdirSync(join(dir, "custom/runs")).filter((n) => n.startsWith("evr_"))).toHaveLength(1);
    expect(() => resolveConfig({ resultsDir: "" } as never)).toThrow(/resultsDir: must be a directory path/);
  });

  it("streams attempts while the case runs, and a retry truncates the attempt", async () => {
    const dir = mkdtempDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const config = resolveConfig(
      {
        agent: async () => {
          calls++;
          emit({ type: "tool_call", tool_name: calls === 1 ? "flaky" : "lookup", args: { n: calls } } as never);
          if (calls === 1) throw new Error("boom");
          await gate;
          emit({ type: "tool_call", tool_name: "refund", args: {} } as never);
          return "ok";
        },
      },
      dir,
    );
    const cases = loadCasesSync(
      [
        writeCase(
          dir,
          "c.yaml",
          "id: c\ninput: hi\nretries: 1\nallow_empty: true\nexpect: { tools: [lookup, refund] }\n",
        ),
      ],
      {
        cwd: dir,
      },
    );
    const reporter = resultsReporter({ dir: join(dir, "runs"), cwd: dir, git: false });
    reporter.onRunStart({ mode: "live", cases: 1, ci: false });
    const done = runCases(cases, {
      mode: "live",
      config,
      onCaseStart: reporter.onCaseStart,
      observer: { attemptStart: reporter.onAttemptStart, event: reporter.onEvent },
      onCaseDone: reporter.onCaseDone,
    });
    const caseDir = join(reporter.writer.runDir, "cases/c");
    const file = join(caseDir, "attempt-1.trajectory.jsonl");
    await expect.poll(() => (existsSync(file) ? lines(file).length : 0)).toBe(2);
    const live = lines(file);
    expect(live[0]).toMatchObject({ id: expect.stringMatching(/^trj_/), input: "hi" });
    expect(live[1]).toMatchObject({ type: "tool_call", tool_name: "lookup", id: expect.stringMatching(/^evt_/) });
    expect(json(join(reporter.writer.runDir, "run.json")).status).toBe("running");
    expect(json(join(caseDir, "index.json")).items).toEqual([
      { n: 1, status: "running", trajectory: "attempt-1.trajectory.jsonl" },
    ]);
    await expect.poll(() => (json(join(reporter.writer.runDir, "index.json")).items as unknown[]).length).toBe(1);
    expect(json(join(reporter.writer.runDir, "index.json")).items).toEqual([
      { id: "c", dir: "cases/c", attempts: "cases/c/index.json", status: "running", file: "c.yaml", tags: [] },
    ]);
    release();
    const report = await done;
    reporter.onRunEnd(report);
    expect(reporter.writer.ok).toBe(true);
    const final = lines(file);
    expect(final.slice(1).map((e) => e.tool_name)).toEqual(["lookup", "refund"]);
    expect(final[0]).toMatchObject({ output: "ok", latency_ms: expect.any(Number) });
    expect(json(join(caseDir, "index.json")).items).toEqual([
      expect.objectContaining({ n: 1, status: "passed", retries: 1 }),
    ]);
    expect(json(join(reporter.writer.runDir, "run.json"))).toMatchObject({ status: "passed", ok: true });
  });

  it("marks an interrupted run and its unfinished cases", () => {
    const dir = mkdtempDir();
    const w = new ResultsWriter({ dir, git: false });
    const lc = fakeCase("slow");
    w.start({ mode: "live", cases: 1, ci: false });
    w.caseStart(lc);
    w.attemptStart(lc, 1, { $schema: "x", id: "trj_1", started_at: "2026-01-01T00:00:00.000Z" });
    w.interrupt();
    w.interrupt();
    expect(json(join(w.runDir, "run.json"))).toMatchObject({ status: "interrupted", ended_at: expect.any(String) });
    expect(json(join(w.runDir, "index.json")).items).toEqual([expect.objectContaining({ status: "incomplete" })]);
    expect(json(join(w.runDir, "cases/slow/index.json")).items).toEqual([
      expect.objectContaining({ n: 1, status: "incomplete" }),
    ]);
    expect(readRunsIndex(dir)?.[0]).toMatchObject({ status: "interrupted" });
  });

  it("never fails the run on a write error: warns once and stops writing", async () => {
    const dir = project({ "viewport.config.mjs": SHOP_CONFIG, "evals/a.yaml": "input: r:A-1\n" });
    mkdirSync(join(dir, ".viewport/evals"), { recursive: true });
    writeFileSync(join(dir, ".viewport/evals/runs"), "a file where the dir should be");
    const r = await cli(["run", "--mode", "live"], dir);
    expect(r.code).toBe(0);
    expect(r.err.match(/results not written/g)).toHaveLength(1);
  });

  it("does not write results through a symlinked .viewport directory", async () => {
    const dir = project({ "viewport.config.mjs": SHOP_CONFIG, "evals/a.yaml": "input: r:A-1\n" });
    const outside = mkdtempSync(join(tmpdir(), "viewport-outside-"));
    try {
      symlinkSync(outside, join(dir, ".viewport"), "dir");
      const r = await cli(["run", "--mode", "live"], dir);
      expect(r.code).toBe(0);
      expect(r.err.match(/results not written/g)).toHaveLength(1);
      expect(r.err).toContain("not writing outside the project");
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("names case dirs safely", () => {
    expect(caseDirName("refund-once")).toBe("refund-once");
    expect(caseDirName("tests/test_x.py::test_a[1/2]")).toMatch(/^tests_test_x\.py__test_a_1_2_-[0-9a-f]{12}$/);
    expect(caseDirName("..")).toMatch(/^case-[0-9a-f]{12}$/);
    expect(caseDirName(".hidden")).toMatch(/^hidden-[0-9a-f]{12}$/);
    expect(caseDirName("é😀")).toMatch(/^case-[0-9a-f]{12}$/);
    expect(caseDirName("a/é😀")).toMatch(/^a___-[0-9a-f]{12}$/); // one _ per code point, as in Python
    expect(caseDirName("x".repeat(101))).toMatch(/^x{64}-[0-9a-f]{12}$/);
  });

  it("refuses everything outside the layout", () => {
    for (const ok of [
      "index.json",
      "index-3.json",
      "evr_1/run.json",
      "evr_1/report.json",
      "evr_1/index.json",
      "evr_1/cases/a.b/verdict.json",
      "evr_1/cases/a/attempt-2.trajectory.jsonl",
      "evr_1/cases/a/attempt-1.diff.json",
    ])
      expect(isResultsPath(ok), ok).toBe(true);
    for (const bad of [
      ".index.lock",
      "index-0.json",
      "../index.json",
      "evr_1/../index.json",
      "evr_1/run.html",
      "evr_1/.run.json.123.tmp",
      ".evr/run.json",
      "evr_1/cases/../verdict.json",
      "evr_1/cases/a/attempt-0.world.json",
      "evr_1/cases/a/attempt-1.trajectory.json",
      "evr_1/cases/a/other.json",
      "/index.json",
      "evr_1\\run.json",
    ])
      expect(isResultsPath(bad), bad).toBe(false);
  });
});

describe("runs index", () => {
  const summary = (i: number) => ({
    $schema: "https://getviewport.com/schemas/evals/run/v1.json",
    id: `evr_${String(i).padStart(26, "0")}`,
    status: "passed",
    started_at: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0").slice(-3)}Z`,
    mode: "replay",
    tool: { package: "p", version: "1", language: "python" },
    cases: 0,
    counts: { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
  });

  it("pages 500 runs per file, newest first, and drops pages it no longer needs", () => {
    const dir = mkdtempDir();
    const items = Array.from({ length: 1203 }, (_, i) => ({
      id: `evr_${String(i).padStart(26, "0")}`,
      path: `evr_${String(i).padStart(26, "0")}/run.json`,
      status: "passed",
      started_at: "2026-01-01T00:00:00.000Z",
      mode: "replay",
      language: "typescript",
      counts: summary(0).counts,
    }));
    writeRunsIndex(dir, items);
    const p0 = json(join(dir, "index.json"));
    const p2 = json(join(dir, "index-2.json"));
    valid("index", p0);
    valid("index", p2);
    expect(p0).toMatchObject({ page: 0, pages: 3, next: "index-1.json" });
    expect(p0).not.toHaveProperty("prev");
    expect(json(join(dir, "index-1.json"))).toMatchObject({ page: 1, prev: "index.json", next: "index-2.json" });
    expect(p2).toMatchObject({ page: 2, prev: "index-1.json" });
    expect((p0.items as unknown[]).length).toBe(500);
    expect((p2.items as unknown[]).length).toBe(203);
    expect((p0.items as Array<{ id: string }>)[0]?.id).toBe(items[1202]?.id);
    expect(readRunsIndex(dir)).toHaveLength(1203);
    writeRunsIndex(dir, items.slice(0, 10));
    expect(existsSync(join(dir, "index-1.json"))).toBe(false);
    expect(existsSync(join(dir, "index-2.json"))).toBe(false);
  });

  it("keeps every update when many writers race for the lock", async () => {
    const dir = mkdtempDir();
    const { fork } = await import("node:child_process");
    const script = join(dir, "upsert.mjs");
    writeFileSync(
      script,
      `const { createJiti } = await import(${JSON.stringify(import.meta.resolve("jiti"))});
const { upsertRun } = await createJiti(import.meta.url).import(${JSON.stringify(join(root, "ts/src/report/results/indexes.ts"))});
const [dir, from] = process.argv.slice(2);
for (let i = 0; i < 10; i++) upsertRun(dir, JSON.parse(process.env.RUN_TEMPLATE.replaceAll("@", String(Number(from) + i).padStart(26, "0"))));
`,
    );
    const template = JSON.stringify({ ...summary(0), id: "evr_@" });
    // Two writers still race for every update; four locally. Process start-up, not the work, dominates on CI.
    const writers = process.env.CI ? [0, 100] : [0, 100, 200, 300];
    const children = writers.map(
      (from) =>
        new Promise<number>((done) => {
          const child = fork(script, [dir, String(from)], {
            env: { ...process.env, RUN_TEMPLATE: template },
            execArgv: [],
            stdio: "inherit",
          });
          child.on("exit", (code) => done(code ?? 1));
        }),
    );
    expect(await Promise.all(children)).toEqual(writers.map(() => 0));
    expect(readRunsIndex(dir)).toHaveLength(writers.length * 10); // no update lost
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  }, 30_000); // forks writer processes; process start-up dominates on shared CI runners

  it("breaks a stale lock and times out on a live one", () => {
    const dir = mkdtempDir();
    writeFileSync(join(dir, LOCK_FILE), "{}");
    expect(() => withLock(dir, LOCK_FILE, () => 1, { timeoutMs: 50 })).toThrow(/held by another process/);
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, LOCK_FILE), old, old);
    expect(withLock(dir, LOCK_FILE, () => 2, { timeoutMs: 50 })).toBe(2);
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  it("rebuilds every index with reindex, and an unreadable index by scanning", async () => {
    const dir = project({ "viewport.config.mjs": SHOP_CONFIG, "evals/shop.yaml": SHOP_SUITE });
    await cli(["run", "--mode", "live"], dir);
    await cli(["run", "--mode", "live", "--grep", "once"], dir);
    const before = readFileSync(join(runsDir(dir), "index.json"), "utf8");
    const run = readdirSync(runsDir(dir))
      .filter((n) => n.startsWith("evr_"))
      .sort()[0] as string;
    const caseIndex = readFileSync(join(runsDir(dir), run, "index.json"), "utf8");
    const attemptIndex = readFileSync(join(runsDir(dir), run, "cases/refund-twice/index.json"), "utf8");
    rmSync(join(runsDir(dir), "index.json"));
    rmSync(join(runsDir(dir), run, "index.json"));
    rmSync(join(runsDir(dir), run, "cases/refund-twice/index.json"));
    mkdirSync(join(runsDir(dir), "not-a-run"));
    symlinkSync(tmpdir(), join(runsDir(dir), "evr_link"));
    const r = await cli(["results", "reindex"], dir);
    expect(r).toMatchObject({ code: 0, out: "reindexed .viewport/evals/runs: 2 runs, 4 cases\n" });
    expect(readFileSync(join(runsDir(dir), "index.json"), "utf8")).toBe(before);
    expect(readFileSync(join(runsDir(dir), run, "index.json"), "utf8")).toBe(caseIndex);
    expect(readFileSync(join(runsDir(dir), run, "cases/refund-twice/index.json"), "utf8")).toBe(attemptIndex);

    writeFileSync(join(runsDir(dir), "index.json"), "{not json");
    upsertRun(runsDir(dir), json(join(runsDir(dir), run, "run.json")));
    expect(readFileSync(join(runsDir(dir), "index.json"), "utf8")).toBe(before);

    expect((await cli(["results"], dir)).err).toMatch(/missing action/);
    expect((await cli(["results", "rebuild"], dir)).err).toMatch(/unknown action "rebuild"/);
    expect((await cli(["results", "--help"], dir)).out).toMatch(/^Usage: viewport-evals results reindex/);
    expect((await cli(["results", "reindex", "elsewhere"], dir)).out).toBe("reindexed elsewhere: 0 runs, 0 cases\n");
  });
});

function mkdtempDir(): string {
  const dir = join(tmpdir(), `vpe-results-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeCase(dir: string, name: string, text: string): string {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}

function fakeCase(id: string): LoadedCase {
  return { case: { id, input: "x" }, file: "evals/x.yaml", index: 0 };
}

describe("world states", () => {
  it("adds before and after for declared worlds, even untouched ones", () => {
    const dir = mkdtempDir();
    const w = new ResultsWriter({ dir, git: false });
    const lc = fakeCase("w");
    w.start({ mode: "live", cases: 1, ci: false });
    w.caseStart(lc);
    w.worlds(lc, 1, {
      shop: { initial: { refunds: {} }, final: { refunds: { r: 1 } } },
      crm: { initial: { contacts: {} }, final: { contacts: {} } },
      broken: { initial: { a: 1 }, final: null },
    });
    const t = {
      $schema: "https://getviewport.com/schemas/trajectory/v1.json",
      id: "trj_1",
      started_at: "2026-01-01T00:00:00.000Z",
      events: [
        { id: "e1", type: "tool_call", tool_name: "refund", args: {} },
        {
          id: "e2",
          type: "world_change",
          world: "shop",
          parent_id: "e1",
          changes: [{ op: "add", path: "$.refunds['r']", after: 1 }],
        },
      ],
    };
    w.caseDone({
      id: "w",
      file: lc.file,
      tags: [],
      status: "pass",
      mode: "live",
      passes: 1,
      required: 1,
      total: 1,
      runs: [
        {
          passed: true,
          retries: 0,
          recorded: false,
          assertions: [],
          stats: { tools: [], model_calls: 0, tokens: 0, cost_usd: 0, latency_ms: 0 },
          trajectory: t as never,
        },
      ],
    });
    const doc = json(join(w.runDir, "cases/w/attempt-1.world.json"));
    valid("world", doc);
    expect(doc.worlds).toEqual({
      shop: {
        before: { refunds: {} },
        after: { refunds: { r: 1 } },
        changes: [{ op: "add", path: "$.refunds['r']", after: 1, event: 1, tool_call: 0 }],
      },
      crm: { before: { contacts: {} }, after: { contacts: {} }, changes: [] },
      broken: { before: { a: 1 }, changes: [] },
    });
  });
});
