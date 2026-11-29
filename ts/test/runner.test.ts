import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emit } from "@viewportai/core";
import { FakeClock } from "@viewportai/core/testing";
import { describe, expect, it } from "vitest";
import type { LoadedCase } from "../src/case/load.js";
import { resolveConfig } from "../src/config.js";
import {
  caseHash,
  type Fixture,
  fileFixtureStore,
  fixturePathFor,
  formatFixture,
  memoryFixtureStore,
  parseFixture,
} from "../src/fixture.js";
import { toPosix } from "../src/paths.js";
import {
  AGENT_RETURNED_FUNCTION,
  defaultMode,
  isCi,
  requiredPasses,
  runAgentOnce,
  runCase,
  runCases,
} from "../src/run/runner.js";

const modelCall = () => emit({ type: "model_call", model: "m" });
const lc = (c: LoadedCase["case"], file = "/virtual/evals/c.yaml"): LoadedCase => ({ case: c, file, index: 0 });

describe("file fixture store", () => {
  const dir = mkdtempSync(join(tmpdir(), "vp-evals-fx-"));
  it("writes stable JSON atomically and reads it back", async () => {
    const path = join(dir, "__fixtures__", "a.fixture.json");
    const f: Fixture = { id: "a", runs: [{ trajectory: { events: [], output: 1.5e-7 } }] };
    await fileFixtureStore.write(path, f);
    expect(readFileSync(path, "utf8")).toBe(formatFixture(f));
    expect(readFileSync(path, "utf8").endsWith("}\n")).toBe(true);
    expect(readdirSync(join(dir, "__fixtures__"))).toEqual(["a.fixture.json"]);
    expect(await fileFixtureStore.read(path)).toEqual(f);
    expect(await fileFixtureStore.read(join(dir, "missing.fixture.json"))).toBeUndefined();
  });
  it("rejects malformed fixtures with evals.fixture_invalid", async () => {
    const bad = join(dir, "bad.fixture.json");
    writeFileSync(bad, "{nope");
    await expect(fileFixtureStore.read(bad)).rejects.toThrow(
      expect.objectContaining({ code: "evals.fixture_invalid" }),
    );
    expect(() => parseFixture('{"id": 1}', "x")).toThrow(/expected \{ id, runs/);
    expect(() => parseFixture('{"id": "a", "runs": [{"trajectory": {}}]}', "x")).toThrow(/runs\[0\]\.trajectory/);
    await expect(fileFixtureStore.read(dir)).rejects.toThrow();
  });
  it("puts fixtures next to the case, in a configured directory, or where the case says", () => {
    expect(fixturePathFor({ id: "a" }, "/p/evals/a.yaml")).toBe("/p/evals/__fixtures__/a.fixture.json");
    expect(fixturePathFor({ id: "a" }, "/p/evals/a.yaml", "/p/fx")).toBe("/p/fx/a.fixture.json");
    // `fixture` resolves against the case's directory, so it carries the drive on Windows; always POSIX.
    expect(fixturePathFor({ id: "a", fixture: "f/x.json" }, "/p/evals/a.yaml")).toBe(
      toPosix(resolve("/p/evals/f/x.json")),
    );
  });
});

describe("runner", () => {
  it("defaults the mode from the environment", () => {
    expect(defaultMode({})).toBe("auto");
    expect(defaultMode({ CI: "true" })).toBe("replay");
    expect(defaultMode({ CI: "false" })).toBe("auto");
    expect(defaultMode({ VIEWPORT_EVALS_MODE: "live", CI: "1" })).toBe("live");
    expect(() => defaultMode({ VIEWPORT_EVALS_MODE: "fast" })).toThrow(/must be one of/);
    expect(isCi({ CI: "0" })).toBe(false);
    for (const off of ["false", "FALSE", "False", " false ", "0", ""]) expect(isCi({ CI: off })).toBe(false);
    for (const on of ["true", "TRUE", "1", "yes"]) expect(isCi({ CI: on })).toBe(true);
    expect(defaultMode({ CI: "FALSE" })).toBe("auto");
    expect(requiredPasses({ pass_threshold: 0.8 }, 5)).toBe(4);
    expect(requiredPasses({ min_passes: 2 }, 5)).toBe(2);
    expect(requiredPasses({}, 3)).toBe(3);
  });

  it("times out a slow run with TimeoutError and aborts its signal", async () => {
    let aborted = false;
    const t = await runAgentOnce(
      { id: "v", input: "x" },
      async ({ signal }) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        await new Promise((r) => setTimeout(r, 200));
        return "late";
      },
      { timeoutMs: 10 },
    );
    expect(t.error).toEqual({ type: "TimeoutError", message: "timed out after 10ms" });
    expect(aborted).toBe(true);
  });

  it("fires timeout_ms on the injected clock without real waiting", async () => {
    const clock = new FakeClock(0);
    const started = performance.now();
    const t = await runAgentOnce(
      { id: "v", input: "x" },
      async ({ signal }) => {
        await new Promise((r) => setImmediate(r)); // let the runner arm its timeout on the clock
        clock.advance(60_000); // a minute of workflow time "elapses" instantly
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      },
      { timeoutMs: 60_000, clock },
    );
    expect(t.error).toEqual({ type: "TimeoutError", message: "timed out after 60000ms" });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("passes history, context, session and turn to the agent", async () => {
    const seen: unknown[] = [];
    const t = await runAgentOnce(
      {
        id: "v",
        input: { messages: [{ role: "system", content: "be nice" }], turns: ["hi", "A-1"], context: { tier: "gold" } },
      },
      (input) => {
        input.session.n = ((input.session.n as number) ?? 0) + 1;
        seen.push({
          prompt: input.prompt,
          turn: input.turn,
          n: input.session.n,
          history: input.history.length,
          ctx: input.context.tier,
          id: input.caseId,
        });
        modelCall();
        return { reply: input.prompt };
      },
      { clock: new FakeClock() },
    );
    expect(seen).toEqual([
      { prompt: "hi", turn: 0, n: 1, history: 2, ctx: "gold", id: "v" },
      { prompt: "A-1", turn: 1, n: 2, history: 4, ctx: "gold", id: "v" },
    ]);
    expect(t.events.map((e) => e.turn)).toEqual([0, 1]);
    expect(t.output).toEqual({ reply: "A-1" });
  });

  it("adopts a whole trajectory returned by the agent", async () => {
    const t = await runAgentOnce({ id: "v", input: "x" }, () => ({
      $schema: "https://getviewport.com/schemas/trajectory/v1.json",
      events: [{ type: "model_call", model: "m" }],
      output: "framework output",
    }));
    expect(t.output).toBe("framework output");
    expect(t.events).toHaveLength(1);
  });

  it("runCases runs a bounded pool and reports counts", async () => {
    let active = 0;
    let peak = 0;
    const agent = async (input: { prompt: string }) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      modelCall();
      return input.prompt;
    };
    const config = resolveConfig({ agent });
    const cases = ["a", "b", "c", "d", "e"].map((id) =>
      lc({ id, input: id, expect: { output: id === "e" ? "nope" : id } }, `/virtual/${id}.yaml`),
    );
    cases.push(lc({ id: "s", input: "s", skip: true }));
    const started: string[] = [];
    const done: string[] = [];
    const report = await runCases(cases, {
      mode: "live",
      config,
      concurrency: 2,
      store: memoryFixtureStore(),
      onCaseStart: (c) => started.push(c.case.id),
      onCaseDone: (v) => done.push(v.id),
    });
    expect(peak).toBe(2);
    expect(report.counts).toEqual({ pass: 4, fail: 1, error: 0, skip: 1, xfail: 0, xpass: 0 });
    expect(report.ok).toBe(false);
    expect(report.mode).toBe("live");
    expect(report.tool.language).toBe("typescript");
    expect(started).toHaveLength(6);
    expect(done.sort()).toEqual(["a", "b", "c", "d", "e", "s"]);
  });

  it("writes a fixture in record mode with the case hash and recorder", async () => {
    const store = memoryFixtureStore();
    const c = { id: "rec", input: "x", expect: { output: "x" } };
    const v = await runCase(lc(c), {
      mode: "record",
      config: resolveConfig({
        agent: (i) => {
          modelCall();
          return i.prompt;
        },
      }),
      store,
      ci: false,
      clock: new FakeClock(),
    });
    expect(v.status).toBe("pass");
    const f = store.files.get("/virtual/evals/__fixtures__/rec.fixture.json");
    expect(f?.case_hash).toBe(caseHash(c));
    expect(f?.recorded_at).toBe("2026-01-01T00:00:00.000Z");
    expect(f?.recorder).toMatchObject({ package: "@viewportai/evals", language: "typescript" });
  });

  it("names the mistake when the registered agent is a factory that returns a function", async () => {
    const config = resolveConfig({ agent: () => (prompt: string) => prompt });
    const v = await runCase(lc({ id: "v", input: "hi" }), { mode: "live", config, ci: false });
    expect(v.status).toBe("fail");
    const failed = v.runs[0]?.assertions.filter((a) => !a.passed).map((a) => a.message) ?? [];
    expect(failed.some((m) => m.includes(AGENT_RETURNED_FUNCTION))).toBe(true);
  });

  it("turns an unexpected internal failure into an error verdict", async () => {
    const store = { read: () => Promise.reject(new Error("disk on fire")), write: () => Promise.resolve() };
    const v = await runCase(lc({ id: "v", input: "x" }), {
      mode: "replay",
      config: resolveConfig({}),
      store,
      ci: true,
    });
    expect(v.status).toBe("error");
    expect(v.error).toEqual({ code: "evals.run_failed", message: "disk on fire" });
  });
});

describe("model matrix and flake detection", () => {
  it("runs each case once per model with its own fixture, model attribute and when blocks", async () => {
    const seen: Array<string | undefined> = [];
    const store = memoryFixtureStore();
    const config = resolveConfig({
      agent: (input) => {
        seen.push(input.model);
        emit({ type: "model_call", model: input.model ?? "?", usage: { input_tokens: 100, output_tokens: 10 } });
        return "ok";
      },
    });
    const report = await runCases(
      [
        lc({
          id: "c",
          input: "hi",
          expect: { output: "ok", when: [{ model: "claude-haiku-*", expect: { budget: { tokens: 50 } } }] },
        }),
      ],
      { config, mode: "record", store, models: ["claude-sonnet-4-6", "claude-haiku-4-5"] },
    );
    expect(seen).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5"]);
    expect(report.verdicts.map((v) => [v.model, v.status])).toEqual([
      ["claude-sonnet-4-6", "pass"],
      ["claude-haiku-4-5", "fail"],
    ]);
    expect(report.models?.map((r) => [r.model, r.pass_rate])).toEqual([
      ["claude-sonnet-4-6", 1],
      ["claude-haiku-4-5", 0],
    ]);
    expect([...store.files.keys()].sort()).toEqual([
      "/virtual/evals/__fixtures__/c.claude-haiku-4-5.fixture.json",
      "/virtual/evals/__fixtures__/c.claude-sonnet-4-6.fixture.json",
    ]);
    const run = store.files.get("/virtual/evals/__fixtures__/c.claude-haiku-4-5.fixture.json")?.runs[0]?.trajectory;
    expect(run?.attributes?.["viewport.evals.model"]).toBe("claude-haiku-4-5");
  });

  it("classifies a failure flaky when a re-run passes, regressed when none does", async () => {
    let n = 0;
    const flaky = resolveConfig({
      agent: () => {
        modelCall();
        n++;
        return n % 2 === 0 ? "ok" : "nope";
      },
    });
    const c = lc({ id: "c", input: "hi", expect: { output: "ok" } });
    let report = await runCases([c], { config: flaky, mode: "live", store: memoryFixtureStore(), repeat: 3 });
    expect(report.verdicts[0]?.flake).toEqual({ status: "flaky", passes: 2, reruns: 3 });
    expect(report.flakes).toEqual({ flaky: 1, regressed: 0 });
    expect(report.ok).toBe(true);
    const broken = resolveConfig({
      agent: () => {
        modelCall();
        return "nope";
      },
    });
    report = await runCases([c], { config: broken, mode: "live", store: memoryFixtureStore(), repeat: 2 });
    expect(report.verdicts[0]?.flake).toEqual({ status: "regressed", passes: 0, reruns: 2 });
    expect(report.ok).toBe(false);
  });
});

describe("simulated users", () => {
  it("a turn producer writes the next turns until it stops, recorded as simulated messages", async () => {
    const seen: Array<[number, string]> = [];
    const config = resolveConfig({
      agent: (input) => {
        modelCall();
        seen.push([input.turn, input.prompt]);
        return `reply ${input.turn}`;
      },
    });
    const report = await runCases(
      [lc({ id: "c", input: "hi", expect: { output: "reply 2", events: [{ type: "message", count: 2 }] } })],
      {
        config,
        mode: "live",
        store: memoryFixtureStore(),
        user: (c) => {
          expect(c.lastReply).toBe(`reply ${c.turn - 1}`);
          return c.turn === 3 ? null : `follow-up ${c.turn}`;
        },
      },
    );
    const v = report.verdicts[0];
    expect(v?.status).toBe("pass");
    expect(seen).toEqual([
      [0, "hi"],
      [1, "follow-up 1"],
      [2, "follow-up 2"],
    ]);
    const msgs = (v?.runs[0]?.trajectory?.events ?? []).filter((e) => e.type === "message");
    expect(msgs.map((m) => [(m as { content?: unknown }).content, m.turn, m.attributes])).toEqual([
      ["follow-up 1", 1, { simulated: true }],
      ["follow-up 2", 2, { simulated: true }],
    ]);
  });

  it("converse and the openevals bridge inside trace", async () => {
    const { converse, openevalsUser, trace } = await import("../src/index.js");
    // openevals' custom simulated user shape: ({ trajectory, turnCounter }) => ({ role: "user", content })
    const mySimulatedUser = async ({ trajectory }: { trajectory: unknown[]; turnCounter: number }) => ({
      role: "user",
      content: trajectory.length === 0 ? "refund please" : "thanks",
    });
    let conv: Awaited<ReturnType<typeof converse>> | undefined;
    const t = await trace(
      async () => {
        conv = await converse(
          async (text) => {
            modelCall();
            return `ok: ${text}`;
          },
          openevalsUser(mySimulatedUser),
          { maxTurns: 2 },
        );
      },
      { fixture: false },
    );
    expect(conv?.messages.map((m) => m.content)).toEqual([
      "refund please",
      "ok: refund please",
      "thanks",
      "ok: thanks",
    ]);
    expect(t.events.filter((e) => e.type === "message").map((e) => (e as { content?: unknown }).content)).toEqual([
      "refund please",
      "thanks",
    ]);
  });
});

describe("the default fixture store", () => {
  it("records inside the config's rootDir and refuses a fixtures directory symlinked out of it", async () => {
    const root = mkdtempSync(join(tmpdir(), "vpe-runner-contain-"));
    try {
      const project = join(root, "project");
      const elsewhere = join(root, "elsewhere");
      mkdirSync(join(project, "evals"), { recursive: true });
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, join(project, "evals", "__fixtures__"), "dir");
      const config = resolveConfig({ agent: () => (modelCall(), "ok") }, project);
      const v = await runCase(lc({ id: "c", input: "x" }, join(project, "evals", "c.yaml")), {
        mode: "record",
        config,
        ci: false,
      });
      expect(v.status).toBe("error");
      expect(v.error?.message).toMatch(/not writing outside the project/);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
