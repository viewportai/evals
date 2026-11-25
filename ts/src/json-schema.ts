import { z } from "zod";
import { PACKAGE_NAME, PRODUCT_NAME } from "./meta.js";
import { CaseFileSchema } from "./schema.js";

/** JSON Schema for case files, for editor autocomplete and validation. */
export function caseJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(CaseFileSchema, {
    target: "draft-2020-12",
    unrepresentable: "any",
    cycles: "ref",
    reused: "ref",
  }) as Record<string, unknown>;
  return {
    $schema: schema["$schema"],
    $id: `https://unpkg.com/${PACKAGE_NAME}/schema/case.schema.json`,
    title: `${PRODUCT_NAME} case file`,
    description: "A single case, or { defaults, cases } for a suite file.",
    ...Object.fromEntries(Object.entries(schema).filter(([k]) => k !== "$schema")),
  };
}
