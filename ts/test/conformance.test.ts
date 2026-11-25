import { join } from "node:path";
import { stableJson } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { runConformance } from "../src/conformance.js";

const ROOT = join(import.meta.dirname, "..", "..", "spec", "conformance");
const outputs = await runConformance(ROOT);

describe("conformance vectors (spec/conformance)", () => {
  it("has no pending vectors", () => {
    expect(outputs.filter((o) => o.expected === undefined).map((o) => o.id)).toEqual([]);
  });
  for (const o of outputs.filter((x) => x.expected !== undefined)) {
    it(o.id, () => {
      expect(stableJson(o.output, { indent: 2 })).toBe(stableJson(o.expected, { indent: 2 }));
    });
  }
});
