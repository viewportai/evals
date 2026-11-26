// Model matrix and flake summaries against the shared fixture in spec/matrix (Python checks the same file).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyFlake, flakeCounts, flakeLine, type MatrixVerdict, modelSummary, modelsTable } from "../src/matrix.js";

const fixture = JSON.parse(readFileSync(join(__dirname, "..", "..", "spec", "matrix", "summary.json"), "utf8")) as {
  models: string[];
  verdicts: MatrixVerdict[];
  expected: { rows: unknown; flakes: unknown; table: string[]; flake_lines: string[] };
};

describe("model matrix", () => {
  it("matches the shared fixture", () => {
    const rows = modelSummary(fixture.verdicts, fixture.models);
    expect(rows).toEqual(fixture.expected.rows);
    expect(flakeCounts(fixture.verdicts)).toEqual(fixture.expected.flakes);
    expect(modelsTable(rows)).toEqual(fixture.expected.table);
    expect(fixture.verdicts.flatMap((v) => (v.flake ? [flakeLine(v)] : []))).toEqual(fixture.expected.flake_lines);
  });

  it("a failure is flaky when any re-run passes", () => {
    expect(classifyFlake(1, 3)).toEqual({ status: "flaky", passes: 1, reruns: 3 });
    expect(classifyFlake(0, 3).status).toBe("regressed");
  });
});
