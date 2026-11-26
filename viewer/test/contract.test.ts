import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { schemaUrl } from "../src/contract/types.js";
import { checkSchema, parseSchemaId } from "../src/contract/version.js";
import { FIXTURES, SCHEMAS, WRITER_SAMPLE } from "./helpers.js";

describe("schema ids", () => {
  it("parses getviewport.com schema ids", () => {
    expect(parseSchemaId("https://getviewport.com/schemas/evals/trajectory_diff/v1.json")).toEqual({
      path: "evals/trajectory_diff",
      major: 1,
    });
    expect(parseSchemaId("https://getviewport.com/schemas/trajectory/v12.json")).toEqual({
      path: "trajectory",
      major: 12,
    });
    expect(parseSchemaId("https://example.com/schemas/evals/run/v1.json")).toBeUndefined();
    expect(parseSchemaId("evals/run/v1")).toBeUndefined();
  });

  it("builds the ids it checks", () => {
    expect(schemaUrl("run")).toBe("https://getviewport.com/schemas/evals/run/v1.json");
    expect(schemaUrl("trajectory", 2)).toBe("https://getviewport.com/schemas/trajectory/v2.json");
  });

  it("accepts a missing $schema and older or equal majors, refuses newer ones and other documents", () => {
    expect(checkSchema({}, "run")).toEqual({ ok: true, major: 1 });
    expect(checkSchema({ $schema: schemaUrl("run") }, "run")).toEqual({ ok: true, major: 1 });
    expect(checkSchema({ $schema: schemaUrl("run", 0) }, "run")).toEqual({ ok: true, major: 0 });
    expect(checkSchema({ $schema: schemaUrl("run", 2) }, "run")).toEqual({
      ok: false,
      reason: "newer",
      found: 2,
      supported: 1,
    });
    expect(checkSchema({ $schema: schemaUrl("world") }, "run")).toMatchObject({ ok: false, reason: "mismatch" });
    expect(checkSchema({ $schema: 42 }, "run")).toMatchObject({ ok: false, reason: "mismatch" });
    expect(checkSchema(null, "run")).toEqual({ ok: true, major: 1 });
  });
});

function jsonFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...jsonFiles(p));
    else if (name.endsWith(".json")) out.push(p);
  }
  return out;
}

describe("fixtures conform to the evals JSON Schemas (spec/schemas/evals)", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  for (const kind of ["run", "index", "verdict", "report", "world", "invariants", "trajectory_diff"]) {
    const schema = JSON.parse(readFileSync(join(SCHEMAS, "evals", kind, "v1.json"), "utf8"));
    ajv.addSchema(schema);
  }
  for (const [label, dir] of [
    ["generated fixtures", FIXTURES],
    ["evals writer sample", WRITER_SAMPLE],
  ] as const) {
    const files = jsonFiles(dir);
    it(`${label}: every v1 document validates (${files.length} files)`, () => {
      let checked = 0;
      for (const file of files) {
        const doc = JSON.parse(readFileSync(file, "utf8"));
        // The run written by a "newer viewport-evals" is v2 on purpose; the viewer must refuse it.
        if (typeof doc.$schema === "string" && doc.$schema.endsWith("/v2.json")) continue;
        const validate = ajv.getSchema(doc.$schema);
        expect(validate, `${relative(dir, file)} names ${doc.$schema}`).toBeDefined();
        const ok = validate?.(doc);
        expect(ok, `${relative(dir, file)}: ${JSON.stringify(validate?.errors?.slice(0, 3))}`).toBe(true);
        checked++;
      }
      expect(checked).toBeGreaterThan(10);
    });
  }
});
