import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Agent } from "../src/agent.js";
import { fromFunction } from "../src/adapters/function.js";
import { resolveConfig } from "../src/config.js";
import { writeFixture } from "../src/fixtures.js";
import type { LoadedCase } from "../src/loader.js";
import { requiredPasses, runCase, runCases } from "../src/runner.js";
import { mkCase, traj, tool } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "vpe-"));

function loaded(c: Record<string, unknown>, dir = tmp()): LoadedCase {
  const kase = mkCase(c);
  return { case: kase, file: join(dir, "case.yaml"), fixturePath: join(dir, "__fixtures__", `${kase.id}.json`) };
}

/** Agent that calls tool "a" or "b" according to a script of runs. */
function scripted(script: string[]): Agent & { calls: number } {
  const agent = {
    calls: 0,
    async run() {
      const name = script[agent.calls++ % script.length]!;
      if (name === "throw") throw new Error("503 overloaded");
      return traj([tool(name)], name);
    },
  };
  return agent;
}

describe("requiredPasses", () => {
  it("handles counts, fractions and defaults", () => {
    expect(requiredPasses(5, undefined)).toBe(5);
    expect(requiredPasses(5, 4)).toBe(4);
    expect(requiredPasses(5, 0.8)).toBe(4);
    expect(requiredPasses(5, 0.5)).toBe(3);
    expect(() => requiredPasses(3, 4)).toThrow(/greater than runs/);
    expect(() => requiredPasses(3, 1.5)).toThrow(/integer/);
  });
});

describe("live mode", () => {
  it("applies pass thresholds over several runs", async () => {
    const agent = scripted(["a", "b", "a", "a", "b"]);
    const config = resolveConfig({ agents: { s: agent } });
    const r = await runCase(loaded({ runs: 5, pass_threshold: 3, expect: { tools: ["a"] } }), { mode: "record", config });
    expect(r).toMatchObject({ status: "pass", passed: 3, required: 3, total: 5 });
    expect(r.runs).toHaveLength(5);
  });

  it("stops early once the outcome is decided", async () => {
    const pass = scripted(["a"]);
    const r1 = await runCase(loaded({ runs: 5, pass_threshold: 2, expect: { tools: ["a"] } }), {
      mode: "live",
      config: resolveConfig({ agents: { s: pass } }),
    });
    expect(r1.runs).toHaveLength(2);
    const fail = scripted(["b"]);
    const r2 = await runCase(loaded({ runs: 5, pass_threshold: 4, expect: { tools: ["a"] } }), {
      mode: "live",
      config: resolveConfig({ agents: { s: fail } }),
    });
    expect(r2).toMatchObject({ status: "fail", passed: 0 });
    expect(r2.runs).toHaveLength(2);
  });

  it("retries agent errors but not assertion failures", async () => {
    const agent = scripted(["throw", "throw", "a"]);
    const r = await runCase(loaded({ retries: 2, expect: { tools: ["a"] } }), {
      mode: "live",
      config: resolveConfig({ agents: { s: agent } }),
    });
    expect(r.status).toBe("pass");
    expect(r.runs[0]?.retries).toBe(2);

    const noRetry = scripted(["throw", "a"]);
    const r2 = await runCase(loaded({ expect: { tools: ["a"] } }), { mode: "live", config: resolveConfig({ agents: { s: noRetry } }) });
    expect(r2.status).toBe("fail");
    expect(r2.runs[0]?.assertions[0]?.message).toBe("agent threw: 503 overloaded");
  });

  it("enforces timeouts", async () => {
    const slow = fromFunction(() => new Promise((res) => setTimeout(() => res("late"), 500)));
    const r = await runCase(loaded({ timeout_ms: 20, expect: {} }), { mode: "live", config: resolveConfig({ agents: { s: slow } }) });
    expect(r.runs[0]?.trajectory.error).toBe("timed out after 20ms");
    expect(r.status).toBe("fail");
  });

  it("runs multi-turn conversations with growing history", async () => {
    const seen: number[] = [];
    const agent = fromFunction(async (input, rec) => {
      seen.push(input.messages.length);
      rec.modelCall({ model: "m", input_tokens: 1, output_tokens: 1 });
      return `turn ${input.turn}: ${input.prompt}`;
    });
    const r = await runCase(
      loaded({
        input: { messages: [{ role: "system", content: "sys" }], turns: ["one", "two", "three"] },
        expect: { model_calls: 3, output: "turn 2: three" },
      }),
      { mode: "live", config: resolveConfig({ agents: { s: agent } }) },
    );
    expect(r.status).toBe("pass");
    expect(seen).toEqual([2, 4, 6]);
  });

  it("errors clearly when the agent cannot be resolved", async () => {
    const r = await runCase(loaded({ expect: {} }), { mode: "live", config: resolveConfig({}) });
    expect(r).toMatchObject({ status: "error", message: expect.stringMatching(/no agents configured/) });
    const two = resolveConfig({ agents: { a: scripted(["a"]), b: scripted(["b"]) } });
    expect((await runCase(loaded({ expect: {} }), { mode: "live", config: two })).message).toMatch(/several/);
    expect((await runCase(loaded({ agent: "zzz", expect: {} }), { mode: "live", config: two })).message).toMatch(/unknown agent "zzz"/);
  });

  it("marks skipped cases", async () => {
    const r = await runCase(loaded({ skip: "flaky upstream", expect: {} }), { mode: "live", config: resolveConfig({}) });
    expect(r).toMatchObject({ status: "skip", message: "flaky upstream" });
  });
});

describe("record and replay", () => {
  it("records fixtures and replays them offline", async () => {
    const dir = tmp();
    const lc = loaded({ id: "rec", runs: 2, expect: { tools: ["a"] } }, dir);
    const agent = scripted(["a"]);
    await runCase(lc, { mode: "record", config: resolveConfig({ agents: { s: agent } }) });
    const fixture = JSON.parse(readFileSync(lc.fixturePath, "utf8"));
    expect(fixture).toMatchObject({ version: 1, case: "rec", agent: "s" });
    expect(fixture.runs).toHaveLength(2);

    // Replay needs no agents at all.
    const r = await runCase(lc, { mode: "replay", config: resolveConfig({}) });
    expect(r).toMatchObject({ status: "pass", passed: 2, total: 2 });
    expect(agent.calls).toBe(2);
  });

  it("applies thresholds to recorded runs", async () => {
    const lc = loaded({ pass_threshold: 0.5, expect: { tools: ["a"] } });
    await writeFixture(lc.fixturePath, "t", [traj([tool("a")]), traj([tool("b")]), traj([tool("a")])]);
    expect(await runCase(lc, { mode: "replay", config: resolveConfig({}) })).toMatchObject({ status: "pass", passed: 2, required: 2 });
    const strict = { ...lc, case: { ...lc.case, pass_threshold: undefined } };
    expect(await runCase(strict, { mode: "replay", config: resolveConfig({}) })).toMatchObject({ status: "fail", required: 3 });
  });

  it("reports a missing fixture as an error", async () => {
    const r = await runCase(loaded({ expect: {} }), { mode: "replay", config: resolveConfig({}) });
    expect(r).toMatchObject({ status: "error", message: expect.stringMatching(/no fixture.*--mode record/) });
  });

  it("summarizes a batch with counts", async () => {
    const agent = scripted(["a"]);
    const config = resolveConfig({ agents: { s: agent }, concurrency: 2 });
    const s = await runCases(
      [loaded({ id: "p", expect: { tools: ["a"] } }), loaded({ id: "f", expect: { tools: ["z"] } }), loaded({ id: "s", skip: true, expect: {} })],
      { mode: "live", config },
    );
    expect(s.counts).toEqual({ pass: 1, fail: 1, skip: 1, error: 0 });
    expect(s.ok).toBe(false);
    expect(s.results.map((r) => r.id)).toEqual(["p", "f", "s"]);
  });
});
