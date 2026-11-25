import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { caseJsonSchema } from "../src/json-schema.js";
import { parseCaseFile } from "../src/loader.js";

describe("case schema", () => {
  it("parses a single case and a suite with defaults", () => {
    expect(parseCaseFile("id: a\ninput: hi\nexpect:\n  tools: [x]\n", "a.yaml")).toHaveLength(1);
    const suite = parseCaseFile(
      [
        "defaults:",
        "  tags: [full]",
        "  runs: 3",
        "  expect:",
        "    budget: { tokens: 100 }",
        "    tools: { not_called: [danger] }",
        "cases:",
        "  - id: a",
        "    tags: [x]",
        "    input: hi",
        "    expect:",
        "      budget: { cost_usd: 1 }",
        "      tools: { called: [ok] }",
        "  - id: b",
        "    runs: 1",
        "    input: hi",
        "    expect: {}",
      ].join("\n"),
      "s.yaml",
    );
    expect(suite[0]).toMatchObject({
      tags: ["full", "x"],
      runs: 3,
      expect: { budget: { tokens: 100, cost_usd: 1 }, tools: { not_called: ["danger"], called: ["ok"] } },
    });
    expect(suite[1]?.runs).toBe(1);
  });

  it("rejects typos and bad values with paths", () => {
    expect(() => parseCaseFile("id: a\ninput: hi\nexpect:\n  tools: { not_caled: [x] }\n", "a.yaml")).toThrow(/not_caled/);
    expect(() => parseCaseFile("id: a\ninput: hi\nexpect:\n  model_calls: { min: 3, max: 1 }\n", "a.yaml")).toThrow(/min must be <= max/);
    expect(() => parseCaseFile("id: 'bad id'\ninput: hi\nexpect: {}\n", "a.yaml")).toThrow(/id/);
    expect(() => parseCaseFile("id: a\ninput: {}\nexpect: {}\n", "a.yaml")).toThrow(/prompt, messages or turns/);
    expect(() => parseCaseFile("id: a\ninput: hi\nexpect: [\n", "a.yaml")).toThrow();
  });

  it("keeps the published JSON Schema in sync with the zod schema", () => {
    const committed = JSON.parse(readFileSync(new URL("../schema/case.schema.json", import.meta.url), "utf8"));
    expect(committed).toEqual(caseJsonSchema());
  });

  it("publishes named definitions editors can use", () => {
    const s = caseJsonSchema() as { $defs: Record<string, unknown> };
    for (const name of ["Case", "Expect", "ToolsExpect", "Matcher", "MatcherOps", "Budget", "Range"]) {
      expect(s.$defs[name], name).toBeDefined();
    }
  });
});
