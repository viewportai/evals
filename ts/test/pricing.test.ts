import { describe, expect, it } from "vitest";
import { callCost, DEFAULT_PRICES, findPrice, mergePrices, trajectoryCost } from "../src/pricing.js";
import { traj } from "./helpers.js";

describe("pricing", () => {
  it("finds exact, prefixed and provider-qualified models", () => {
    const t = { "m-1": { input: 1, output: 2 }, "m-1-large": { input: 3, output: 4 } };
    expect(findPrice("m-1", t)?.input).toBe(1);
    expect(findPrice("m-1-large-2026", t)?.input).toBe(3);
    expect(findPrice("provider/M-1", t)?.input).toBe(1);
    expect(findPrice("other", t)).toBeUndefined();
  });

  it("computes cost including cache tokens", () => {
    const table = { m: { input: 2, output: 10, cache_read: 0.5 } };
    const cost = callCost(
      { type: "model_call", model: "m", input_tokens: 1000, output_tokens: 100, cache_read_tokens: 2000 },
      table,
    );
    expect(cost).toBeCloseTo((2000 + 1000 + 1000) / 1e6);
  });

  it("ships defaults and lets overrides win", () => {
    expect(DEFAULT_PRICES["claude-opus-5-5"]).toBeDefined();
    const merged = mergePrices({ "claude-opus-5-5": { input: 0, output: 0 } });
    const t = traj([{ type: "model_call", model: "claude-opus-5-5", input_tokens: 1e6, output_tokens: 1e6 }]);
    expect(trajectoryCost(t, merged).usd).toBe(0);
    expect(trajectoryCost(t, DEFAULT_PRICES).usd).toBe(24);
  });
});
