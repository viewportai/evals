/**
 * The published JSON Schema (spec/schemas/evals/case/v1.json) and the loader's validator must agree on what a case
 * file is. The validator adds checks a schema cannot express (RE2 validity, cross-field limits); everything
 * structural must be accepted or rejected by both. Corpus: every case in the conformance vectors, plus mutations.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadYaml } from "@viewportai/core/yaml";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { caseFileIssues } from "../src/case/validate.js";

const root = join(import.meta.dirname, "..", "..");
const readJson = (p: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(root, p), "utf8")) as Record<string, unknown>;

const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const s of ["matcher", "range", "invariant"]) ajv.addSchema(readJson(`../core/spec/schemas/${s}/v1.json`));
const schemaValid = ajv.compile(readJson("spec/schemas/evals/case/v1.json"));

/** `skip`: files that are not YAML core reads (raw control characters), so beyond a JSON Schema. */
const yamlIn = (dir: string, skip: readonly string[] = []): Array<[string, unknown]> =>
  readdirSync(join(root, dir))
    .filter((n) => n.endsWith(".yaml") && !skip.includes(n))
    .map((n) => [`${dir}/${n}`, loadYaml(readFileSync(join(root, dir, n), "utf8"), { file: n }).value]);

const valid: Array<[string, unknown]> = [];
for (const kind of ["spec/conformance/verdicts", "spec/conformance/runner"]) {
  for (const [file, doc] of yamlIn(kind)) {
    for (const v of (doc as { vectors: Array<{ name: string; case?: unknown; expect?: unknown }> }).vectors) {
      valid.push([`${file}#${v.name}`, v.case ?? { id: "v", input: "x", expect: v.expect ?? {} }]);
    }
  }
}
valid.push(...yamlIn("spec/conformance/load/valid"));

const base = { id: "v", input: "x" };
const invalid: Array<[string, unknown]> = [
  // Duplicates and unreadable files are beyond a JSON Schema.
  ...yamlIn("spec/conformance/load/invalid", ["control-escape.yaml", "control-noncharacter.yaml"]).filter(
    ([f]) =>
      // Glob validity (RE2) is beyond a JSON Schema too.
      !["suite-duplicate-id.yaml", "invariants-duplicate.yaml", "invariants-file-missing.yaml", "glob.yaml"].some((x) =>
        f.endsWith(x),
      ),
  ),
  ["unknown top-level key", { ...base, expected: {} }],
  ["missing input", { id: "v" }],
  ["bad id", { ...base, id: "-x" }],
  ["runs zero", { ...base, runs: 0 }],
  ["retries negative", { ...base, retries: -1 }],
  ["pass_threshold over 1", { ...base, pass_threshold: 1.5 }],
  ["both thresholds", { ...base, pass_threshold: 0.5, min_passes: 1 }],
  ["prompt and turns", { ...base, input: { prompt: "a", turns: ["b"] } }],
  ["empty turns", { ...base, input: { turns: [] } }],
  ["bad message role", { ...base, input: { messages: [{ role: "robot", content: "x" }] } }],
  ["tools unknown key", { ...base, expect: { tools: { calls_: [] } } }],
  ["call without tool_name", { ...base, expect: { tools: { calls: [{ args: {} }] } } }],
  ["which zero", { ...base, expect: { tools: { calls: [{ tool_name: "a", which: 0 }] } } }],
  ["which word", { ...base, expect: { tools: { calls: [{ tool_name: "a", which: "some" }] } } }],
  ["budget object", { ...base, expect: { budget: { tokens: { max: 1 } } } }],
  ["budget negative", { ...base, expect: { budget: { cost_usd: -1 } } }],
  ["budget unknown", { ...base, expect: { budget: { dollars: 1 } } }],
  ["model_calls negative", { ...base, expect: { model_calls: -1 } }],
  ["error empty object", { ...base, expect: { error: {} } }],
  ["error unknown key", { ...base, expect: { error: { code: "x" } } }],
  ["approval status enum", { ...base, expect: { approvals: { status: { a: "ok" } } } }],
  ["event without type", { ...base, expect: { events: [{ where: {} }] } }],
  ["use item with two keys", { ...base, expect: { use: [{ a: 1, b: 2 }] } }],
  ["skills tokens string", { ...base, expect: { skills: { tokens: "many" } } }],
  ["invariant without name", { ...base, expect: { invariants: [{ never: { tool: "a" } }] } }],
  [
    "invariant with two operators",
    {
      ...base,
      expect: { invariants: [{ name: "x", each: { tool: "a" }, after: { tool: "b" }, never: { tool: "c" } }] },
    },
  ],
  ["invariant ok on approval", { ...base, expect: { invariants: [{ name: "x", never: { approval: {}, ok: true } }] } }],
  [
    "invariant two selector kinds",
    { ...base, expect: { invariants: [{ name: "x", never: { tool: "a", event: "b" } }] } },
  ],
  [
    "invariant bad path",
    { ...base, expect: { invariants: [{ name: "x", each: { tool: "a" }, limit: { max: 1, by: "a" } }] } },
  ],
  [
    "invariant within on after",
    { ...base, expect: { invariants: [{ name: "x", each: { tool: "a" }, after: { tool: "b", within: "1h" } }] } },
  ],
  ["invariants file with extra key", { ...base, expect: { invariants: { file: "a.yaml", name: "x" } } }],
  ["world bad name", { ...base, world: { "1x": {} } }],
  ["world unknown key", { ...base, world: { crm: { seeds: {} } } }],
  ["world seed not an object", { ...base, world: { crm: { seed: [] } } }],
  ["defaults world use empty", { cases: [base], defaults: { world: { crm: { use: "" } } } }],
  ["world path without $", { ...base, world: { crm: {} }, expect: { world: { crm: { changed: ["refunds"] } } } }],
  ["world expect unknown key", { ...base, world: { crm: {} }, expect: { world: { crm: { changes: [] } } } }],
  [
    "world expect inside within",
    { ...base, world: { crm: {} }, expect: { agents: { within: { a: { world: { crm: { changed: [] } } } } } } },
  ],
  [
    "invariant never with each",
    { ...base, expect: { invariants: [{ name: "x", each: { tool: "a" }, never: { tool: "c" } }] } },
  ],
  [
    "invariant same on limit",
    { ...base, expect: { invariants: [{ name: "x", each: { tool: "a" }, limit: { max: 1 }, same: "$.a" }] } },
  ],
  [
    "invariant fractional count",
    { ...base, expect: { invariants: [{ name: "x", each: { tool: "a" }, limit: { max: 1.5 } }] } },
  ],
  ["invariant after without each", { ...base, expect: { invariants: [{ name: "x", after: { tool: "b" } }] } }],
  ["empty suite", { cases: [] }],
  ["suite case without id", { cases: [{ input: "x" }] }],
  ["suite unknown key", { cases: [base], default: {} }],
];

describe("case schema and validator agree", () => {
  for (const [name, doc] of valid) {
    it(`accepts ${name}`, () => {
      expect({ schema: schemaValid(doc) ? [] : schemaValid.errors, validator: caseFileIssues(doc) }).toEqual({
        schema: [],
        validator: [],
      });
    });
  }
  for (const [name, doc] of invalid) {
    it(`rejects ${name}`, () => {
      expect({ schema: schemaValid(doc), validator: caseFileIssues(doc).length > 0 }).toEqual({
        schema: false,
        validator: true,
      });
    });
  }
});
