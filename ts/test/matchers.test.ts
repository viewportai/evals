import { describe, expect, it } from "vitest";
import { isOperatorObject, match } from "../src/matchers.js";
import type { Matcher } from "../src/schema.js";

const passes = async (m: Matcher, v: unknown) => expect(await match(m, v)).toEqual([]);
const fails = async (m: Matcher, v: unknown, re?: RegExp) => {
  const f = await match(m, v);
  expect(f.length).toBeGreaterThan(0);
  if (re) expect(f.join("\n")).toMatch(re);
};

describe("matchers", () => {
  it("treats scalars as equality", async () => {
    await passes("a", "a");
    await passes(3, 3);
    await fails(3, "3", /expected 3/);
    await passes(null, null);
  });

  it("matches plain objects partially and reports missing keys", async () => {
    await passes({ a: 1 }, { a: 1, b: 2 });
    await fails({ a: 1, c: 3 }, { a: 1 }, /value\.c: missing/);
    await passes({ a: { b: { regex: "^x" } } }, { a: { b: "xyz" } });
    await passes({ gone: { exists: false } }, { a: 1 });
  });

  it("matches arrays element-wise with exact length", async () => {
    await passes([1, { gt: 1 }], [1, 2]);
    await fails([1], [1, 2], /expected 1 items/);
  });

  it("distinguishes operator objects from patterns", () => {
    expect(isOperatorObject({ lte: 5 })).toBe(true);
    expect(isOperatorObject({ lte: 5, other: 1 })).toBe(false);
    expect(isOperatorObject({})).toBe(false);
  });

  it("supports string operators", async () => {
    await passes({ contains: "ell" }, "hello");
    await passes({ icontains: "HELLO" }, "well hello");
    await passes({ not_contains: "bye" }, "hello");
    await fails({ not_contains: "ell" }, "hello");
    await passes({ regex: "^h.*o$" }, "hello");
    await passes({ regex: { pattern: "HELLO", flags: "i" } }, "hello");
    await passes({ starts_with: "he", ends_with: "lo" }, "hello");
    await passes({ contains: "refund_id" }, { refund_id: "R-1" });
  });

  it("supports contains on arrays", async () => {
    await passes({ contains: "b" }, ["a", "b"]);
    await passes({ contains: { id: 2 } }, [{ id: 1 }, { id: 2, x: 1 }]);
    await fails({ contains: "c" }, ["a", "b"]);
  });

  it("supports numeric, length, type and exists", async () => {
    await passes({ gte: 1, lt: 10 }, 5);
    await fails({ lte: 4 }, 5, /<= 4/);
    await fails({ gt: 1 }, "5", /expected a number/);
    await passes({ length: { min: 2, max: 3 } }, "abc");
    await passes({ length: 2 }, [1, 2]);
    await passes({ type: "integer" }, 4);
    await fails({ type: "integer" }, 4.5);
    await passes({ type: "array" }, []);
    await passes({ exists: true }, 0);
    await fails({ exists: true }, null);
  });

  it("validates JSON Schema and parses JSON strings", async () => {
    const schema = { type: "object", required: ["a"], properties: { a: { type: "number" } } };
    await passes({ schema }, { a: 1 });
    await passes({ schema }, '{"a": 1}');
    await passes({ schema }, '```json\n{"a": 1}\n```');
    await fails({ schema }, { a: "x" }, /schema:/);
    await passes({ schema: { type: "string", minLength: 2 } }, "ab");
  });

  it("supports JSON path matchers", async () => {
    const v = JSON.stringify({ items: [{ id: "a1", n: 1 }, { id: "a2", n: 2 }] });
    await passes({ path: { "$.items[0].id": "a1" } }, v);
    await passes({ path: { "$.items[*].n": { gte: 1 } } }, v);
    await fails({ path: { "$.items[*].n": { gte: 2 } } }, v);
    await fails({ path: { "$.missing": "x" } }, v, /nothing at/);
    await passes({ path: { "$.missing": { exists: false } } }, v);
  });

  it("supports combinators", async () => {
    await passes({ any_of: ["a", "b"] }, "b");
    await fails({ any_of: ["a", "b"] }, "c", /none of 2/);
    await passes({ all_of: [{ contains: "a" }, { contains: "b" }] }, "ab");
    await passes({ not: { contains: "x" } }, "abc");
    await fails({ not: { contains: "a" } }, "abc");
  });

  it("deep-equals with equals", async () => {
    await passes({ equals: { a: [1, 2] } }, { a: [1, 2] });
    await fails({ equals: { a: [1, 2] } }, { a: [1, 2], b: 1 });
  });

  it("uses the judge from context and applies thresholds", async () => {
    const judge = async () => ({ pass: true, score: 0.6, reason: "meh" });
    expect(await match({ judge: { rubric: "r" } }, "x", { judge })).toEqual([]);
    expect((await match({ judge: { rubric: "r", threshold: 0.8 } }, "x", { judge }))[0]).toMatch(/score 0.6: meh/);
    expect((await match({ judge: { rubric: "r" } }, "x"))[0]).toMatch(/no judge is configured/);
  });
});
