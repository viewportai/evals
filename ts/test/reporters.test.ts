import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { renderJson, renderJunit, renderMarkdown, renderPretty } from "../src/reporters/index.js";
import { runCases } from "../src/runner.js";
import { mkCase, model, tool, traj } from "./helpers.js";

async function summary() {
  const agent = { run: async () => traj([model(100, 10), tool("search", { q: "x" })], "answer <b>&</b>") };
  const config = resolveConfig({ agents: { a: agent }, pricing: { "test-model": { input: 1, output: 5 } } });
  const mk = (c: Record<string, unknown>) => ({ case: mkCase(c), file: "/repo/cases/x.yaml", fixturePath: "/tmp/none.json" });
  return {
    config,
    s: await runCases(
      [
        mk({ id: "good", expect: { tools: ["search"] } }),
        mk({ id: "bad", runs: 2, pass_threshold: 1, expect: { tools: ["book"], output: { contains: "|pipe|" } } }),
        mk({ id: "skipped", skip: "wip", expect: {} }),
      ],
      { mode: "live", config },
    ),
  };
}

describe("reporters", () => {
  it("pretty shows failures with the tool sequence", async () => {
    const { s, config } = await summary();
    const out = renderPretty(s, { prices: config.pricing, color: false });
    expect(out).toContain("PASS good");
    expect(out).toContain("FAIL bad (0/2 passed, need 1)");
    expect(out).toContain("tools.called: missing book; called search");
    expect(out).toContain("tools: search | model calls: 1 | tokens: 110");
    expect(out).toContain("SKIP skipped");
    expect(out).toMatch(/1 passed, 1 failed, 1 skipped/);
  });

  it("json includes stats and assertions", async () => {
    const { s, config } = await summary();
    const j = JSON.parse(renderJson(s, { prices: config.pricing, cwd: "/repo" }));
    expect(j.ok).toBe(false);
    expect(j.results[0]).toMatchObject({ id: "good", file: "cases/x.yaml", status: "pass" });
    expect(j.results[0].runs[0].stats).toEqual({
      tools: ["search"],
      model_calls: 1,
      input_tokens: 100,
      output_tokens: 10,
      cost_usd: 0.00015,
      latency_ms: 0,
    });
  });

  it("junit is well-formed and escapes content", async () => {
    const { s, config } = await summary();
    const x = renderJunit(s, { prices: config.pricing, cwd: "/repo" });
    expect(x).toMatch(/^<\?xml/);
    expect(x).toContain('<testsuite name="cases/x.yaml" tests="3" failures="1" errors="0" skipped="1"');
    expect(x).toContain('<testcase classname="cases/x.yaml" name="bad"');
    expect(x).toContain("<failure message=");
    expect(x).toContain('<skipped message="wip"/>');
    expect(x).not.toContain("<b>");
    const opens = (x.match(/<testcase /g) ?? []).length;
    expect(opens).toBe((x.match(/<\/testcase>/g) ?? []).length);
  });

  it("markdown summarizes for a PR comment", async () => {
    const { s, config } = await summary();
    const md = renderMarkdown(s, { prices: config.pricing });
    expect(md).toContain("### Viewport Evals: 1 of 3 cases failed");
    expect(md).toContain("| `bad` | FAIL | 0/2 (need 1) | tools.called: missing book; called search |");
    expect(md).toContain("Cost: $");
    expect(md).toContain("<details><summary>1 passing case</summary>");
  });
});
