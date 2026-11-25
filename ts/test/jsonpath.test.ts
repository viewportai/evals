import { describe, expect, it } from "vitest";
import { parsePath, queryPath } from "../src/jsonpath.js";

const doc = {
  order: { id: "A-1", items: [{ sku: "x", qty: 1 }, { sku: "y", qty: 3 }] },
  "weird key": 7,
};

describe("jsonpath", () => {
  it("resolves child, index and negative index", () => {
    expect(queryPath(doc, "$.order.id")).toEqual(["A-1"]);
    expect(queryPath(doc, "$.order.items[0].sku")).toEqual(["x"]);
    expect(queryPath(doc, "$.order.items[-1].qty")).toEqual([3]);
  });
  it("supports wildcards, bracket keys and recursive descent", () => {
    expect(queryPath(doc, "$.order.items[*].sku")).toEqual(["x", "y"]);
    expect(queryPath(doc, "$['weird key']")).toEqual([7]);
    expect(queryPath(doc, "$..qty")).toEqual([1, 3]);
    expect(queryPath(doc, "order.id")).toEqual(["A-1"]);
  });
  it("returns nothing for missing paths and throws on bad syntax", () => {
    expect(queryPath(doc, "$.nope.deeper")).toEqual([]);
    expect(queryPath(doc, "$.order.items[9]")).toEqual([]);
    expect(() => parsePath("$.order[?(@.x)]")).toThrow(/unsupported/);
  });
});
