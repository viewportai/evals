import { describe, expect, it } from "vitest";
import { evaluate } from "../src/assertions/index.js";
import { ctxFor, mkCase, model, tool, traj } from "./helpers.js";

async function run(expectSpec: Record<string, unknown>, t = sample(), config = {}) {
  const c = mkCase({ expect: expectSpec });
  return evaluate(c, t, ctxFor(c, config));
}
const failed = (rs: Awaited<ReturnType<typeof run>>) => rs.filter((r) => !r.pass);
const sample = () =>
  traj(
    [
      model(100, 20),
      tool("search", { q: "flights to LIS", limit: 5 }, { results: [{ id: "TP208", price: 612 }] }),
      model(200, 30),
      tool("hold", { id: "TP208" }, { hold_id: "H-1" }),
      model(300, 40),
    ],
    "Held TP208 for $612.",
    { latency_ms: 1200 },
  );

describe("tool assertions", () => {
  it("passes required tools in any order, in order, and exactly", async () => {
    expect(failed(await run({ tools: ["hold", "search"] }))).toEqual([]);
    expect(failed(await run({ tools: { in_order: ["search", "hold"] } }))).toEqual([]);
    expect(failed(await run({ tools: { exactly: ["search", "hold"] } }))).toEqual([]);
  });

  it("fails with a useful message", async () => {
    const [r1] = failed(await run({ tools: ["book"] }));
    expect(r1?.message).toBe("missing book; called search, hold");
    const [r2] = failed(await run({ tools: { in_order: ["hold", "search"] } }));
    expect(r2?.name).toBe("tools.in_order");
    const [r3] = failed(await run({ tools: { exactly: ["search"] } }));
    expect(r3?.message).toMatch(/expected exactly search; got search, hold/);
  });

  it("checks forbidden tools, allow-lists, first and last", async () => {
    expect(failed(await run({ tools: { not_called: ["hold"] } }))[0]?.message).toMatch(/forbidden tool called: hold/);
    expect(failed(await run({ tools: { only: ["search"] } }))[0]?.message).toMatch(/outside the allow-list: hold/);
    expect(failed(await run({ tools: { first: "search", last: "hold" } }))).toEqual([]);
    expect(failed(await run({ tools: { first: "hold" } }))).toHaveLength(1);
  });

  it("checks total and per-tool counts", async () => {
    expect(failed(await run({ tools: { count: 2, counts: { search: { max: 1 } } } }))).toEqual([]);
    expect(failed(await run({ tools: { count: { max: 1 } } }))[0]?.message).toMatch(/<= 1 tool calls; got 2/);
    expect(failed(await run({ tools: { counts: { book: { min: 1 } } } }))).toHaveLength(1);
  });

  it("checks pairwise ordering", async () => {
    expect(failed(await run({ tools: { order: [{ before: "search", after: "hold" }] } }))).toEqual([]);
    expect(failed(await run({ tools: { order: [{ before: "hold", after: "search" }] } }))).toHaveLength(1);
    expect(failed(await run({ tools: { order: [{ before: "search", after: "book" }] } }))[0]?.message).toMatch(/missing book/);
  });

  it("matches arguments and results", async () => {
    const ok = await run({
      tools: {
        calls: [
          { name: "search", args: { q: { contains: "LIS" }, limit: { lte: 10 } }, result: { path: { "$.results[0].id": "TP208" } } },
          { name: "hold", args: { id: "TP208" }, error: false },
        ],
      },
    });
    expect(failed(ok)).toEqual([]);
    const bad = failed(await run({ tools: { calls: [{ name: "search", args: { limit: { gt: 10 } } }] } }));
    expect(bad[0]?.message).toMatch(/args\.limit: expected > 10, got 5/);
    expect(failed(await run({ tools: { calls: [{ name: "book" }] } }))[0]?.message).toBe("no call to book");
  });

  it("supports match: all / first / last / nth / count", async () => {
    const t = traj([tool("s", { n: 1 }), tool("s", { n: 2 }), tool("s", { n: 3 })]);
    expect(failed(await run({ tools: { calls: [{ name: "s", args: { n: { gte: 1 } }, match: "all" }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "s", args: { n: 2 }, match: "all" }] } }, t))[0]?.message).toMatch(/call #1 of 3/);
    expect(failed(await run({ tools: { calls: [{ name: "s", args: { n: 1 }, match: "first" }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "s", args: { n: 3 }, match: "last" }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "s", args: { n: 2 }, nth: 2 }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "s", args: { n: { gte: 2 } }, count: 2 }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "x", count: 0 }] } }, t))).toEqual([]);
  });

  it("checks tool errors", async () => {
    const t = traj([tool("lookup", { id: "Z" }, undefined, "order Z not found")]);
    expect(failed(await run({ tools: { calls: [{ name: "lookup", error: true }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "lookup", error: { contains: "not found" } }] } }, t))).toEqual([]);
    expect(failed(await run({ tools: { calls: [{ name: "lookup", error: false }] } }, t))).toHaveLength(1);
    expect(failed(await run({ tools: { no_errors: true } }, t))[0]?.message).toMatch(/lookup: order Z not found/);
  });
});

describe("round trips and budgets", () => {
  it("checks model call ranges", async () => {
    expect(failed(await run({ model_calls: 3 }))).toEqual([]);
    expect(failed(await run({ model_calls: { max: 2 } }))[0]?.message).toBe("expected <= 2 model calls; got 3");
  });

  it("checks token, cost and latency budgets", async () => {
    // 600 input + 90 output = 690 tokens; cost = (600*1 + 90*5)/1e6 = 0.00105
    expect(failed(await run({ budget: { tokens: 690, input_tokens: 600, output_tokens: { max: 90 }, cost_usd: 0.0011, latency_ms: 1200 } }))).toEqual([]);
    const over = failed(await run({ budget: { tokens: 500, cost_usd: 0.001, latency_ms: 1000 } }));
    expect(over.map((r) => r.name)).toEqual(["budget.tokens", "budget.latency_ms", "budget.cost_usd"]);
    expect(over[0]?.message).toBe("690 tokens exceeds budget 500 tokens");
  });

  it("prefers reported cost and fails clearly on unknown models", async () => {
    const reported = traj([{ type: "model_call", model: "mystery", input_tokens: 10, output_tokens: 10, cost: 0.5 }]);
    expect(failed(await run({ budget: { cost_usd: 0.4 } }, reported))[0]?.message).toMatch(/\$0.5000 exceeds/);
    const unknown = traj([{ type: "model_call", model: "mystery", input_tokens: 10, output_tokens: 10 }]);
    expect(failed(await run({ budget: { cost_usd: 1 } }, unknown))[0]?.message).toMatch(/cannot price model\(s\) mystery/);
  });

  it("lets config override prices", async () => {
    const r = await run({ budget: { cost_usd: 0.0001 } }, sample(), { pricing: { "test-model": { input: 0.01, output: 0.01 } } });
    expect(failed(r)).toEqual([]);
  });

  it("falls back to summed event latency", async () => {
    const t = traj([model(1, 1, { latency_ms: 400 }), model(1, 1, { latency_ms: 700 })]);
    expect(failed(await run({ budget: { latency_ms: 1000 } }, t))[0]?.message).toBe("1100ms exceeds budget 1000ms");
  });
});

describe("output, error and custom assertions", () => {
  it("runs a list of output matchers", async () => {
    const r = await run({ output: [{ contains: "TP208" }, { regex: "\\$6\\d\\d" }, { contains: "nope" }] });
    expect(r.map((x) => [x.name, x.pass])).toEqual([
      ["output[0]", true],
      ["output[1]", true],
      ["output[2]", false],
    ]);
  });

  it("fails fast when the agent threw unexpectedly", async () => {
    const t = traj([model()], undefined, { error: "rate limited" });
    const r = await run({ tools: ["x"], output: "y" }, t);
    expect(r).toEqual([{ name: "error", pass: false, message: "agent threw: rate limited" }]);
  });

  it("can expect an error", async () => {
    const t = traj([], undefined, { error: "input too long" });
    expect(failed(await run({ error: true }, t))).toEqual([]);
    expect(failed(await run({ error: { contains: "too long" } }, t))).toEqual([]);
    expect(failed(await run({ error: true }))[0]?.message).toMatch(/expected the agent to fail/);
  });

  it("runs custom plugins with options", async () => {
    const assertions = {
      "max-output-words": ({ trajectory, options }: { trajectory: { output: unknown }; options: unknown }) => {
        const words = String(trajectory.output).split(/\s+/).length;
        const max = (options as { max: number }).max;
        return { pass: words <= max, message: `${words} words` };
      },
      boom: () => {
        throw new Error("kaput");
      },
    };
    const r = await run(
      { custom: [{ use: "max-output-words", with: { max: 2 } }, { use: "boom" }, { use: "missing" }] },
      sample(),
      { assertions },
    );
    expect(r.map((x) => [x.name, x.pass, x.message])).toEqual([
      ["custom:max-output-words", false, "4 words"],
      ["custom:boom", false, "plugin threw: kaput"],
      ["custom:missing", false, 'no assertion plugin named "missing" in config'],
    ]);
  });
});
