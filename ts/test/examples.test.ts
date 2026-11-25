import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { loadCases } from "../src/loader.js";
import { runCases } from "../src/runner.js";

const ROOT = resolve(import.meta.dirname, "../..");

describe("examples replay from recorded fixtures (no API keys)", () => {
  it("toy agent: every case passes in replay", async () => {
    const config = await loadConfig("examples/ts/toy-agent/viewport-evals.config.mjs", ROOT);
    const cases = await loadCases(["examples/ts/toy-agent/cases/**/*.yaml"], { cwd: ROOT });
    const s = await runCases(cases, { mode: "replay", config });
    const failures = s.results.filter((r) => r.status !== "pass").map((r) => `${r.id}: ${r.message ?? JSON.stringify(r.runs.map((x) => x.assertions.filter((a) => !a.pass)))}`);
    expect(failures).toEqual([]);
    expect(s.results).toHaveLength(9);
    const flaky = s.results.find((r) => r.id === "flaky-status");
    expect(flaky).toMatchObject({ passed: 2, required: 2, total: 3 });
  });

  it("otel: imported trace passes in replay with default config", async () => {
    const config = await loadConfig(undefined, ROOT);
    const cases = await loadCases(["examples/ts/otel/cases/*.yaml"], { cwd: ROOT });
    const s = await runCases(cases, { mode: "replay", config });
    expect(s.counts).toEqual({ pass: 1, fail: 0, skip: 0, error: 0 });
  });
});
