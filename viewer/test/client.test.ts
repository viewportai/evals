import { describe, expect, it } from "vitest";
import { isSafeRelative, joinPath, loadJson, UnsafePathError, validateDoc } from "../src/data/client.js";
import { dirFetch, FIXTURES } from "./helpers.js";

describe("joinPath", () => {
  it("joins relative paths, encodes segments and keeps trailing slashes", () => {
    expect(joinPath("/results/", "evr_1/run.json")).toBe("/results/evr_1/run.json");
    expect(joinPath("/results", "evr_1/")).toBe("/results/evr_1/");
    expect(joinPath("/r/", "cases/a b#?/", "index.json")).toBe("/r/cases/a%20b%23%3F/index.json");
    expect(joinPath("/r/", "", "x.json")).toBe("/r/x.json");
  });

  it("refuses paths that could leave the results directory", () => {
    for (const bad of [
      "/etc/passwd",
      "../x.json",
      "a/../../x",
      "./x",
      "a\\b",
      "http://evil/x.json",
      "javascript:alert(1)",
      "a\u0000b",
    ]) {
      expect(isSafeRelative(bad), bad).toBe(false);
      expect(() => joinPath("/r/", bad), bad).toThrow(UnsafePathError);
    }
    expect(isSafeRelative("cases/refund-twice/attempt-1.world.json")).toBe(true);
    expect(isSafeRelative("a..b/x.json")).toBe(true);
  });
});

describe("validateDoc", () => {
  it("checks the kind of an index and the fields screens rely on", () => {
    expect(validateDoc("u", { kind: "runs", items: [] }, "runsIndex").state).toBe("ok");
    expect(validateDoc("u", { kind: "cases", items: [] }, "runsIndex")).toMatchObject({ state: "invalid" });
    expect(validateDoc("u", { kind: "runs" }, "runsIndex")).toMatchObject({
      state: "invalid",
      message: 'expected an array at "items"',
    });
    expect(validateDoc("u", { id: "evr_x" }, "run")).toMatchObject({ state: "invalid" });
    expect(validateDoc("u", { worlds: [] }, "world")).toMatchObject({ state: "invalid" });
    expect(validateDoc("u", [], "verdict")).toMatchObject({ state: "invalid", message: "expected a JSON object" });
  });

  it("reports a newer major as unsupported, and another document's $schema as invalid", () => {
    const newer = { $schema: "https://getviewport.com/schemas/evals/run/v3.json", id: "x", status: "passed" };
    expect(validateDoc("u", newer, "run")).toEqual({ state: "unsupported", url: "u", found: 3, supported: 1 });
    const other = { $schema: "https://getviewport.com/schemas/evals/world/v1.json", id: "x", status: "passed" };
    expect(validateDoc("u", other, "run")).toMatchObject({ state: "invalid" });
  });
});

describe("loadJson", () => {
  const f = dirFetch(FIXTURES);

  it("loads and validates a document", async () => {
    const res = await loadJson(f, "/results/index.json", "runsIndex");
    expect(res.state).toBe("ok");
  });

  it("returns missing, unsupported, invalid and error states instead of throwing", async () => {
    expect(await loadJson(f, "/results/nope.json", "runsIndex")).toEqual({
      state: "missing",
      url: "/results/nope.json",
    });
    expect(await loadJson(f, "/results/evr_01JDP1V2W3X4Y5Z6A7B8C9D0EF/run.json", "run")).toMatchObject({
      state: "unsupported",
      found: 2,
    });
    const notJson = async () => new Response("<html>", { status: 200 });
    expect(await loadJson(notJson, "/x.json", "run")).toMatchObject({ state: "invalid", message: "not valid JSON" });
    const boom = async () => new Response("", { status: 500 });
    expect(await loadJson(boom, "/x.json", "run")).toMatchObject({ state: "error", message: "HTTP 500" });
    const offline = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await loadJson(offline, "/x.json", "run")).toMatchObject({ state: "error", message: "Failed to fetch" });
  });
});
