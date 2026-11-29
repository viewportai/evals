import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LoadedCase } from "../../src/case/load.js";
import { selectCases } from "../../src/cli/run.js";
import { AGENT_CONFIG, cli, project } from "./helpers.js";

const SUITE = `cases:
  - id: refund
    tags: [golden]
    input: "refund t:lookup_order t:issue_refund"
    expect:
      tools: { exactly: [lookup_order, issue_refund] }
      output: { contains: refund }
  - id: wrong
    description: tool order is wrong
    input: "t:issue_refund t:lookup_order"
    expect:
      tools: { exactly: [lookup_order, issue_refund] }
`;

describe("run", () => {
  it("records locally in auto mode, then replays in CI", async () => {
    const dir = project({ "viewport.config.mjs": AGENT_CONFIG, "evals/suite.yaml": SUITE });
    const first = await cli(["run"], dir);
    expect(first.code).toBe(1);
    expect(first.out).toMatch(/^PASS refund {2}\d+ms$/m);
    expect(first.out).toMatch(/^FAIL wrong {2}\d+ms$/m);
    expect(first.out).toContain(
      "  x tools.exactly: expected exactly lookup_order > issue_refund; got issue_refund > lookup_order",
    );
    expect(first.out).toContain("tools: issue_refund > lookup_order | 1 model call | 120 tokens | $0.00123");
    // The scripted agent makes no HTTP calls, so nothing was billed: no "recorded" notice, but fixtures are written.
    expect(first.out).not.toContain("called real models");
    expect(first.out).toMatch(/1 passed, 1 failed \(auto\) in \d+\.\d\ds/);
    expect(existsSync(join(dir, "evals/__fixtures__/refund.fixture.json"))).toBe(true);

    const ci = await cli(["run", "--grep", "^ref"], dir, { env: { CI: "true" } });
    expect(ci.code).toBe(0);
    expect(ci.out).toMatch(/1 passed \(replay\)/);
    expect(ci.out).not.toContain("recorded");
  });

  it("filters by tag, grep and exclude-tag", async () => {
    const dir = project({ "viewport.config.mjs": AGENT_CONFIG, "evals/suite.yaml": SUITE });
    expect((await cli(["run", "--tag", "golden"], dir)).out).not.toContain("wrong");
    expect((await cli(["run", "--exclude-tag", "golden"], dir)).out).not.toContain("PASS refund");
    expect((await cli(["run", "--grep", "order is"], dir)).out).toMatch(/FAIL wrong/);
    const none = await cli(["run", "--tag", "nope"], dir);
    expect(none).toMatchObject({ code: 2, err: "no cases matched the filters (2 loaded)\n" });
    expect((await cli(["run", "x/*.yaml"], dir)).err).toBe("no case files found\n");
    expect((await cli(["run", "--grep", "("], dir)).code).toBe(2);
  });

  it("writes json and junit reports", async () => {
    const dir = project({ "viewport.config.mjs": AGENT_CONFIG, "evals/suite.yaml": SUITE });
    const r = await cli(
      ["run", "--mode", "live", "--reporter", "json=out/r.json", "--reporter", "junit=out/r.xml"],
      dir,
    );
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    const json = JSON.parse(readFileSync(join(dir, "out/r.json"), "utf8"));
    expect(json.mode).toBe("live");
    expect(json.counts).toMatchObject({ pass: 1, fail: 1 });
    expect(readFileSync(join(dir, "out/r.xml"), "utf8")).toContain('<testcase classname="');
  });

  it("adds the github reporter under GitHub Actions", async () => {
    const dir = project({ "viewport.config.mjs": AGENT_CONFIG, "evals/suite.yaml": SUITE });
    const r = await cli(["run", "--mode", "live"], dir, {
      env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: join(dir, "sum.md") },
    });
    expect(r.out).toMatch(/^::error file=.*suite\.yaml,line=8,title=viewport-evals%3A wrong::tools\.exactly/m);
    expect(readFileSync(join(dir, "sum.md"), "utf8")).toContain("| FAIL | `wrong` |");
  });

  it("bails after the first failure", async () => {
    const dir = project({
      "viewport.config.mjs": AGENT_CONFIG,
      "evals/a.yaml": "input: t:x\nexpect: { tools: [y] }\n",
      "evals/b.yaml": "input: t:x\nexpect: { tools: [x] }\n",
    });
    const r = await cli(["run", "--mode", "live", "--bail", "--concurrency", "1"], dir);
    expect(r.out).toMatch(/FAIL a/);
    expect(r.out).toContain("SKIP b  --bail: an earlier case failed");
  });

  it("accepts placeholders without touching written values or comments", async () => {
    const dir = project({
      "viewport.config.mjs": AGENT_CONFIG,
      "evals/accept.yaml":
        "# keep me\ninput: t:a t:b\nexpect:\n  tools: { exactly: ~ } # fill\n  model_calls: ~\n  budget:\n    tokens: ~\n    cost_usd: ~\n    latency_ms: 5000\n",
    });
    const r = await cli(["run", "--mode", "live", "--accept"], dir);
    expect(r.err).toContain(
      "accept.yaml: accepted accept.expect.tools.exactly, accept.expect.model_calls, accept.expect.budget.tokens, accept.expect.budget.cost_usd",
    );
    expect(readFileSync(join(dir, "evals/accept.yaml"), "utf8")).toBe(
      "# keep me\ninput: t:a t:b\nexpect:\n  tools: { exactly: [ a, b ] } # fill\n  model_calls: 1\n  budget:\n    tokens: 144\n    cost_usd: 0.0015\n    latency_ms: 5000\n",
    );
    expect((await cli(["run", "--mode", "live"], dir)).code).toBe(0);
  });

  it("rejects bad flags", async () => {
    const dir = project({ "viewport.config.mjs": AGENT_CONFIG, "evals/suite.yaml": SUITE });
    expect((await cli(["run", "--mode", "fast"], dir)).err).toMatch(/--mode must be one of auto/);
    expect((await cli(["run", "--rerecord", "--mode", "replay"], dir)).code).toBe(2);
    expect((await cli(["run", "--concurrency", "0"], dir)).err).toMatch(/--concurrency must be a positive integer/);
    expect((await cli(["run", "--nope"], dir)).err).toMatch(/Unknown option '--nope'/);
    expect((await cli(["run", "--help"], dir)).out).toMatch(/^Usage: viewport-evals run/);
    expect((await cli(["run", "--reporter", "jsn"], dir)).err).toMatch(/Did you mean "json"/);
  });

  it("reports invalid cases as spec errors", async () => {
    const dir = project({ "evals/bad.yaml": "input: x\nexpect: { tools: { not_caled: [a] } }\n" });
    const r = await cli(["run"], dir);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/bad\.yaml:2:\d+ expect\.tools\.not_caled: .*Did you mean "not_called"/);
  });

  it("watches and re-runs on changes until aborted", async () => {
    const dir = project({
      "viewport.config.mjs": AGENT_CONFIG,
      "evals/w.yaml": "input: t:x\nexpect: { tools: [y] }\n",
    });
    const ac = new AbortController();
    const out: string[] = [];
    const done = cli(["run", "--mode", "live", "--watch"], dir, {
      signal: ac.signal,
      stdout: { write: (s: string) => out.push(s) },
    });
    await expect.poll(() => out.join(""), { timeout: 5000 }).toMatch(/FAIL w/);
    writeFileSync(join(dir, "evals/w.yaml"), "input: t:x\nexpect: { tools: [x] }\n");
    await expect.poll(() => out.join(""), { timeout: 5000 }).toMatch(/PASS w/);
    ac.abort();
    expect((await done).code).toBe(0);
  });
});

describe("non-case YAML under the case globs", () => {
  it("is skipped by run, validate and loadCases; a mistyped case warns; a file given by path still loads", async () => {
    const dir = project({
      "viewport.config.mjs": AGENT_CONFIG,
      "evals/suite.yaml": SUITE,
      "evals/legacy/harness.yaml": "name: old harness\nsteps: [ { run: send_sms } ]\n",
      "evals/typo.yaml": "id: t\ninputs: hi\n",
      "evals/orphan.yaml": "expect: { tools: [lookup] }\n",
    });
    const v = await cli(["validate"], dir);
    expect(v.code).toBe(0);
    // `file` is relative to the process's working directory, as in verdicts.
    const lines = v.err.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^warning: .*evals\/orphan\.yaml: skipped: not a case file\? \(it has expect but no input or cases\)$/,
    );
    expect(lines[1]).toMatch(
      /^warning: .*evals\/typo\.yaml: skipped: not a case file\? \(it has "inputs"; did you mean "input"\?\)$/,
    );
    const r = await cli(["run", "--mode", "live", "--no-results"], dir);
    expect(r.out).toContain("refund");
    expect(r.out + r.err).not.toContain("harness");
    const one = await cli(["validate", "evals/typo.yaml"], dir);
    expect(one.code).toBe(2);
    expect(one.out + one.err).toContain('missing required key "input"');
    const warned: string[] = [];
    const { loadCasesSync } = await import("../../src/case/files.js");
    const ids = loadCasesSync(["evals/**/*.yaml"], { cwd: dir, onWarning: (m) => warned.push(m) }).map(
      (c) => c.case.id,
    );
    expect(ids).toEqual(["refund", "wrong"]);
    expect(warned).toHaveLength(2);
  });
});

describe("selectCases", () => {
  it("matches description too", () => {
    const cases = [{ case: { id: "a", input: "x", description: "hello" }, file: "f", index: 0 }] as LoadedCase[];
    expect(selectCases(cases, { grep: "hell" })).toHaveLength(1);
    expect(selectCases(cases, { grep: "zz" })).toHaveLength(0);
  });
});
