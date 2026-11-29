/**
 * Release gate: nothing a run writes or reports holds a secret, in any mode. Results files, every reporter and every
 * exporter get trajectories masked with the fixtures' patterns and the `redactTrajectory` hook (Python:
 * tests/test_masking.py).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { emit, type Trajectory } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import type { LoadedCase } from "../src/case/load.js";
import { resolveConfig } from "../src/config.js";
import { memoryFixtureStore } from "../src/fixture.js";
import {
  githubReporter,
  jsonReporter,
  junitReporter,
  markdownReporter,
  prettyReporter,
  reporterFor,
} from "../src/report/index.js";
import { type Mode, runCases } from "../src/run/runner.js";
import { project } from "./cli/helpers.js";

const KEY = `sk-${"a1B2c3D4e5F6g7H8i9J0k1L2"}`;
const HOOKED = "hunter2-only-the-hook-knows";

const agent = () => {
  emit({ type: "model_call", model: "m" });
  emit({ type: "tool_call", tool_name: "lookup", args: { api_key: KEY, note: HOOKED }, result: { echo: KEY } });
  return `done with ${KEY} and ${HOOKED}`;
};

const hook = (t: Trajectory): Trajectory => JSON.parse(JSON.stringify(t).replaceAll(HOOKED, "[hooked]")) as Trajectory;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe("masking outside record mode", () => {
  for (const mode of ["live", "replay", "auto"] as Mode[]) {
    it(`masks results files, reporters and exporters in ${mode} mode`, async () => {
      const dir = project({});
      const config = resolveConfig({ agent, replay: { redactTrajectory: hook } }, dir);
      const store = memoryFixtureStore();
      const c: LoadedCase = {
        case: { id: "leak", input: "hi", expect: { output: "nope" } },
        file: join(dir, "c.yaml"),
        index: 0,
      };
      // Replay and auto need a fixture: record one first (record mode already masked before this fix).
      if (mode !== "live") await runCases([c], { config, mode: "record", store, ci: false });
      const out: string[] = [];
      const writer = { write: (s: string) => out.push(s) };
      const summary = join(dir, "summary.md");
      const bodies: string[] = [];
      const fetch = async (_url: string, init: { body: string }) => {
        bodies.push(init.body);
        return new Response("{}", { status: 200 });
      };
      const env = JSON.parse(
        readFileSync(join(import.meta.dirname, "..", "..", "spec", "exporters", "langfuse.golden.json"), "utf8"),
      ).env as Record<string, string>;
      const live: unknown[] = [];
      const spy = {
        name: "spy",
        onAttemptStart: (_c: LoadedCase, _n: number, h: unknown) => void live.push(h),
        onEvent: (_c: LoadedCase, _n: number, e: unknown) => void live.push(e),
        onCaseDone: (v: unknown) => void live.push(v),
      };
      const report = await runCases([c], {
        config,
        mode,
        store,
        ci: false,
        results: join(dir, "results"),
        reporters: [
          spy,
          jsonReporter({ out: writer }),
          junitReporter({ out: writer }),
          markdownReporter({ out: writer }),
          prettyReporter({ out: writer, color: false }),
          githubReporter({ out: writer, env: { GITHUB_STEP_SUMMARY: summary } }),
          reporterFor("langfuse", { out: writer, env, fetch, sleep: async () => {}, runId: "r", now: () => 0 }),
        ],
      });
      expect(report.counts.fail).toBe(1);
      expect(bodies.length).toBeGreaterThan(0);
      const everything = [
        ...files(join(dir, "results")).map((f) => readFileSync(f, "utf8")),
        readFileSync(summary, "utf8"),
        ...out,
        ...bodies,
        JSON.stringify(live),
        JSON.stringify(report),
      ].join("\n");
      expect(everything).toContain("done with");
      expect(everything).not.toContain(KEY);
      expect(everything).not.toContain(HOOKED);
    });
  }
});
