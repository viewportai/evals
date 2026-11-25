import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT, main } from "../src/cli.js";

const ROOT = resolve(import.meta.dirname, "../..");
const TOY = "examples/ts/toy-agent";
const CONFIG = `${TOY}/viewport-evals.config.mjs`;

function io(cwd = ROOT, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), cwd, env, isTTY: false },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

describe("cli", () => {
  it("replays the golden tier and exits 0", async () => {
    const t = io();
    const code = await main(["run", `${TOY}/cases/**/*.yaml`, "--config", CONFIG, "--tag", "golden"], t.io);
    expect(t.err()).toBe("");
    expect(code).toBe(EXIT.ok);
    expect(t.out()).toContain("PASS refund-happy-path");
    expect(t.out()).toMatch(/3 passed/);
  });

  it("runs the full suite live against the toy agent", async () => {
    const t = io();
    const code = await main(["run", `${TOY}/cases/**/*.yaml`, "--config", CONFIG, "--mode", "live", "--reporter", "json"], t.io);
    expect(code).toBe(EXIT.ok);
    const j = JSON.parse(t.out());
    expect(j.counts).toEqual({ pass: 9, fail: 0, skip: 0, error: 0 });
  });

  it("writes reporter files and a GitHub step summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpe-cli-"));
    const stepSummary = join(dir, "summary.md");
    writeFileSync(stepSummary, "");
    const t = io(ROOT, { GITHUB_STEP_SUMMARY: stepSummary });
    const code = await main(
      ["run", `${TOY}/cases/**/*.yaml`, "--config", CONFIG, "--reporter", `junit=${join(dir, "junit.xml")}`, "--reporter", `markdown=${join(dir, "pr.md")}`],
      t.io,
    );
    expect(code).toBe(EXIT.ok);
    expect(readFileSync(join(dir, "junit.xml"), "utf8")).toContain('tests="9"');
    expect(readFileSync(join(dir, "pr.md"), "utf8")).toContain("All cases passed");
    expect(readFileSync(stepSummary, "utf8")).toContain("### Viewport Evals");
  });

  it("exits 1 when a recorded fixture no longer satisfies the case", async () => {
    // Copy the example and tamper with one fixture to simulate a regression.
    const dir = mkdtempSync(join(tmpdir(), "vpe-reg-"));
    cpSync(join(ROOT, TOY, "cases"), join(dir, "cases"), { recursive: true });
    const fx = join(dir, "cases/golden/__fixtures__/refund-happy-path.json");
    const fixture = JSON.parse(readFileSync(fx, "utf8"));
    const events = fixture.runs[0].events;
    events.push({ type: "tool_call", name: "escalate_to_human", args: { order_id: "A-1001" } });
    writeFileSync(fx, JSON.stringify(fixture));
    const t = io(dir);
    const code = await main(["run", "cases/**/*.yaml", "--config", join(ROOT, CONFIG), "--grep", "refund-happy"], t.io);
    expect(code).toBe(EXIT.failed);
    expect(t.out()).toContain("FAIL refund-happy-path");
    expect(t.out()).toContain("tools.not_called: forbidden tool called: escalate_to_human");
    expect(t.out()).toContain("tools.exactly: expected exactly lookup_order, issue_refund; got lookup_order, issue_refund, escalate_to_human");
  });

  it("exits 2 on usage, config and case-file errors", async () => {
    let t = io();
    expect(await main(["run"], t.io)).toBe(EXIT.usage);
    expect(t.err()).toMatch(/at least one glob/);
    t = io();
    expect(await main(["run", `${TOY}/cases/**/*.yaml`, "--mode", "yolo"], t.io)).toBe(EXIT.usage);
    t = io();
    expect(await main(["run", `${TOY}/cases/**/*.yaml`, "--reporter", "html"], t.io)).toBe(EXIT.usage);
    t = io();
    expect(await main(["run", "nope/**/*.yaml"], t.io)).toBe(EXIT.usage);
    expect(t.err()).toMatch(/no case files match/);
    t = io();
    expect(await main(["run", `${TOY}/cases/**/*.yaml`, "--config", CONFIG, "--tag", "nonexistent"], t.io)).toBe(EXIT.usage);

    const dir = mkdtempSync(join(tmpdir(), "vpe-bad-"));
    writeFileSync(join(dir, "bad.yaml"), "id: x\ninput: hi\nexpect:\n  tool: [a]\n");
    t = io(dir);
    expect(await main(["validate", "*.yaml"], t.io)).toBe(EXIT.usage);
    expect(t.err()).toMatch(/bad\.yaml[\s\S]*Unrecognized key: "tool"/);
    t = io();
    expect(await main(["frobnicate"], t.io)).toBe(EXIT.usage);
  });

  it("validates, prints the schema and the version", async () => {
    let t = io();
    expect(await main(["validate", "examples/ts/**/cases/**/*.yaml"], t.io)).toBe(EXIT.ok);
    expect(t.out()).toBe("10 cases valid\n");
    t = io();
    await main(["schema"], t.io);
    expect(JSON.parse(t.out()).title).toBe("Viewport Evals case file");
    t = io();
    await main(["--version"], t.io);
    expect(t.out()).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  it("imports an OTel trace into a fixture and appends runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpe-imp-"));
    const out = join(dir, "fx.json");
    let t = io();
    expect(await main(["import", "examples/ts/otel/trace.json", "--case", "c", "--out", out], t.io)).toBe(EXIT.ok);
    t = io();
    expect(await main(["import", "examples/ts/otel/trace.json", "--case", "c", "--out", out, "--append"], t.io)).toBe(EXIT.ok);
    expect(t.out()).toMatch(/2 runs, 5 events/);
    expect(JSON.parse(readFileSync(out, "utf8")).runs).toHaveLength(2);
  });
});
