import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { configFromEnv, loadConfig, resolveAgent, resolveConfig, validateConfig } from "../../src/config.js";
import { MODES } from "../../src/run/runner.js";

const tmp = () => mkdtempSync(join(tmpdir(), "vpe-config-"));

describe("config", () => {
  it("applies explicit > env > file > defaults", () => {
    const d = resolveConfig({});
    expect(d.cases).toEqual(["evals/**/*.yaml"]);
    expect(d.concurrency).toBe(4);
    expect(d.mode).toBeUndefined();
    expect(d.acceptHeadroom).toBe(0.2);
    const file = resolveConfig(
      { concurrency: 2, mode: "live", cases: "a/*.yaml", fixturesDir: "fx", instrument: ["langgraph"] },
      "/root",
    );
    expect(file).toMatchObject({
      concurrency: 2,
      mode: "live",
      cases: ["a/*.yaml"],
      fixturesDir: resolve("/root", "fx"),
      instrument: ["langgraph"],
    });
    const env = resolveConfig(
      { concurrency: 2, mode: "live", fixturesDir: "fx" },
      "/root",
      undefined,
      {
        VIEWPORT_EVALS_CONCURRENCY: "8",
        VIEWPORT_EVALS_MODE: "replay",
        VIEWPORT_EVALS_FIXTURES_DIR: "env-fx",
        VIEWPORT_EVALS_CASES: "x/*.yaml, y/*.yaml",
        VIEWPORT_EVALS_INSTRUMENT: "false",
      },
      "/cwd",
    );
    expect(env).toMatchObject({
      concurrency: 8,
      mode: "replay",
      fixturesDir: resolve("/cwd", "env-fx"),
      cases: ["x/*.yaml", "y/*.yaml"],
      instrument: false,
    });
  });

  it("parses and rejects env values", () => {
    expect(configFromEnv({ VIEWPORT_EVALS_INSTRUMENT: "1", VIEWPORT_EVALS_MODE: " " })).toEqual({ instrument: true });
    expect(configFromEnv({ VIEWPORT_EVALS_INSTRUMENT: "a,b" })).toEqual({ instrument: ["a", "b"] });
    expect(() => configFromEnv({ VIEWPORT_EVALS_MODE: "fast" })).toThrow(/VIEWPORT_EVALS_MODE must be one of auto/);
    expect(() => configFromEnv({ VIEWPORT_EVALS_CONCURRENCY: "0" })).toThrow(
      /VIEWPORT_EVALS_CONCURRENCY must be a positive integer/,
    );
  });

  it("validates keys with did-you-mean", () => {
    expect(() => validateConfig({ concurency: 2 })).toThrow(
      'evals.concurency: unknown option. Did you mean "concurrency"?',
    );
    expect(() => validateConfig({ concurrency: 1.5, mode: "x" })).toThrow(
      /evals.concurrency: must be a positive integer\nevals.mode: must be one of/,
    );
    expect(() => validateConfig(3)).toThrow("evals: must be an object");
    expect(() => validateConfig({ agent: undefined, replay: { hosts: ["h"], redact: () => ({}) } })).not.toThrow();
    expect(() => validateConfig({ pricing: { m: { input: 1 } } })).toThrow(/pricing/);
  });

  it("keeps its mode list in sync with the runner", async () => {
    for (const m of MODES) expect(() => validateConfig({ mode: m })).not.toThrow();
  });

  it("loads .mjs and .ts config files", async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "viewport.config.mjs"),
      "export default { evals: { concurrency: 3, agent: () => 'hi' } };\n",
    );
    const c = await loadConfig(undefined, { cwd: dir, env: {} });
    expect(c.concurrency).toBe(3);
    expect(c.path).toBe(join(dir, "viewport.config.mjs"));
    expect(resolveAgent(undefined, c).name).toBe("default");
    const ts = tmp();
    writeFileSync(
      join(ts, "viewport.config.ts"),
      "const n: number = 5;\nexport default () => ({ evals: { concurrency: n } });\n",
    );
    expect((await loadConfig(undefined, { cwd: ts, env: { VIEWPORT_EVALS_CONCURRENCY: "6" } })).concurrency).toBe(6);
    expect((await loadConfig(undefined, ts)).concurrency).toBeGreaterThan(0);
  });

  it("reports bad files clearly", async () => {
    const dir = tmp();
    expect((await loadConfig(undefined, { cwd: dir, env: {} })).path).toBeUndefined();
    await expect(loadConfig("nope.ts", { cwd: dir })).rejects.toThrow(/config file not found/);
    writeFileSync(join(dir, "a.mjs"), "export default 3;\n");
    await expect(loadConfig("a.mjs", { cwd: dir })).rejects.toThrow(/default export must be defineConfig/);
    writeFileSync(join(dir, "b.mjs"), "export default { evals: { concurency: 1 } };\n");
    await expect(loadConfig("b.mjs", { cwd: dir })).rejects.toThrow(/b.mjs: evals.concurency: unknown option/);
    writeFileSync(join(dir, "c.mjs"), "throw new Error('boom');\n");
    await expect(loadConfig("c.mjs", { cwd: dir })).rejects.toThrow(/c.mjs: failed to load: boom/);
  });

  it("resolves agents", () => {
    const a = () => 1;
    const one = resolveConfig({ agents: { support: a } });
    expect(resolveAgent(undefined, one).name).toBe("support");
    expect(() => resolveAgent("suport", one)).toThrow(
      /unknown agent "suport"; registered: support. Did you mean "support"/,
    );
    expect(() => resolveAgent(undefined, resolveConfig({}))).toThrow(/no agent is registered/);
    expect(() => resolveAgent(undefined, resolveConfig({ agents: { a, b: a } }))).toThrow(
      /several are registered \(a, b\)/,
    );
  });
});
