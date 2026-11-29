/** The shipped price table (spec/pricing/v1.json) must validate against the schema its `$schema` names. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const read = (p: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(root, p), "utf8")) as Record<string, unknown>;

it("spec/pricing/v1.json validates against spec/schemas/evals/pricing/v1.json", () => {
  const schema = read("spec/schemas/evals/pricing/v1.json");
  const table = read("spec/pricing/v1.json");
  expect(table.$schema).toBe(schema.$id);
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  expect(validate(table), JSON.stringify(validate.errors)).toBe(true);
  expect(
    validate({ ...table, providers: { x: { as_of: "2026-01-01", source: "https://x", models: { m: {} } } } }),
  ).toBe(false);
});
