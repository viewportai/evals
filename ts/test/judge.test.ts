import { describe, expect, it } from "vitest";
import { llmJudge, parseVerdict } from "../src/judge.js";
import { filterCases, type LoadedCase } from "../src/loader.js";
import { mkCase, traj } from "./helpers.js";

describe("llmJudge", () => {
  it("parses verdicts from noisy replies", () => {
    expect(parseVerdict('Sure! {"pass": true, "score": 0.9, "reason": "good"} done')).toEqual({ pass: true, score: 0.9, reason: "good" });
    expect(parseVerdict('{"score": 0.3}')).toEqual({ pass: false, score: 0.3 });
    expect(parseVerdict('{"score": 7}').score).toBe(1);
    expect(parseVerdict("no json here").pass).toBe(false);
  });

  it("sends rubric and output to the completion function", async () => {
    let seen = "";
    const judge = llmJudge({
      complete: async (p) => {
        seen = p;
        return '{"pass": true, "score": 1, "reason": "ok"}';
      },
    });
    const c = mkCase({});
    const v = await judge({ value: { a: 1 }, spec: { rubric: "Mentions a" }, case: c, trajectory: traj([]) });
    expect(v.pass).toBe(true);
    expect(seen).toContain("<rubric>\nMentions a\n</rubric>");
    expect(seen).toContain('"a": 1');
  });
});

describe("filterCases", () => {
  const lc = (id: string, tags: string[], description?: string): LoadedCase => ({
    case: mkCase({ id, tags, ...(description ? { description } : {}) }),
    file: "f.yaml",
    fixturePath: "x.json",
  });
  const all = [lc("a", ["golden"]), lc("b", ["full", "slow"]), lc("c", ["full"], "refund flow")];
  const ids = (xs: LoadedCase[]) => xs.map((x) => x.case.id);

  it("ORs tags, excludes tags, and greps id or description", () => {
    expect(ids(filterCases(all, { tags: ["golden", "full"] }))).toEqual(["a", "b", "c"]);
    expect(ids(filterCases(all, { tags: ["full"], excludeTags: ["slow"] }))).toEqual(["c"]);
    expect(ids(filterCases(all, { grep: "REFUND" }))).toEqual(["c"]);
  });
});
