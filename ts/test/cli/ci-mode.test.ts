/** Finding 4: a committed `mode: "auto"` must not quietly override the CI default (the Python twin is in test_egress.py). */
import { describe, expect, it } from "vitest";
import { resolveMode } from "../../src/run/mode.js";
import { cli, project } from "./helpers.js";

const config = (extra: string): string => `export default {
  evals: {
    agent: () => ({
      $schema: "https://getviewport.com/schemas/trajectory/v1.json",
      output: "ok",
      events: [{ type: "model_call", model: "m" }],
    }),
    mode: "auto",${extra}
  },
};
`;
const CASE = "id: a\ninput: x\nexpect:\n  output: ok\n";

describe("mode under CI", () => {
  it("runs replay and warns once when the config file says auto", async () => {
    const dir = project({ "viewport.config.mjs": config(""), "evals/a.yaml": CASE });
    const r = await cli(["run"], dir, { env: { CI: "true" } });
    expect(r.out).toMatch(/\(replay\)/);
    expect(r.code).toBe(1); // no fixture: replay errors instead of calling a model
    expect(r.err.match(/warning:/g)).toHaveLength(1);
    expect(r.err).toContain('the config file\'s mode "auto" is ignored');
  });

  it("honors ciOverride: true, with a warning", async () => {
    const dir = project({ "viewport.config.mjs": config("\n    ciOverride: true,"), "evals/a.yaml": CASE });
    const r = await cli(["run"], dir, { env: { CI: "true" } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/\(auto\)/);
    expect(r.err).toContain('mode is "auto" (from the config file with ciOverride)');
  });

  it("lets the flag and VIEWPORT_EVALS_MODE choose, with a warning", async () => {
    const dir = project({ "viewport.config.mjs": config(""), "evals/a.yaml": CASE });
    const flag = await cli(["run", "--mode", "live"], dir, { env: { CI: "true" } });
    expect(flag.out).toMatch(/\(live\)/);
    expect(flag.err).toContain("(from --mode)");
    const env = await cli(["run"], dir, { env: { CI: "true", VIEWPORT_EVALS_MODE: "live" } });
    expect(env.out).toMatch(/\(live\)/);
    expect(env.err).toContain("(from VIEWPORT_EVALS_MODE)");
  });

  it("keeps a local config mode as it was, silently", async () => {
    const dir = project({ "viewport.config.mjs": config(""), "evals/a.yaml": CASE });
    const r = await cli(["run"], dir);
    expect(r.out).toMatch(/\(auto\)/);
    expect(r.err).toBe("");
    expect(resolveMode({ ci: false, config: "live", ciOverride: true })).toEqual({ mode: "live" });
  });
});
