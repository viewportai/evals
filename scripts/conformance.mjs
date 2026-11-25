// Cross-language conformance (DESIGN 7.3). Runs every vector in spec/conformance through the TypeScript
// implementation (ts/src/conformance.ts, loaded with jiti, no build needed) and the Python one
// (`python -m viewportai.evals._conformance`), then fails on any difference from `expected` or between the two.
//
//   node scripts/conformance.mjs            both languages, diff against expected and against each other
//   node scripts/conformance.mjs --ts-only  TypeScript only
//   node scripts/conformance.mjs --fill     write missing `expected` from TypeScript, for human review
//   node scripts/conformance.mjs --refill   rewrite EVERY `expected` from TypeScript (after an intended catalog or
//                                           engine change); review the whole diff
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMap, isSeq, parseDocument } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const specRoot = join(root, "spec", "conformance");
const args = new Set(process.argv.slice(2));
const refill = args.has("--refill");
const fill = args.has("--fill") || refill;
const tsOnly = args.has("--ts-only") || fill;

const require = createRequire(join(root, "ts", "package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(join(root, "ts", "src", "conformance.ts"), { interopDefault: false });
const { runConformance, emitLines } = await jiti.import(join(root, "ts", "src", "conformance.ts"));
const { stableJson } = await jiti.import("@viewportai/core");

const outputs = await runConformance(specRoot);
const show = (v) => stableJson(v, { indent: 2 });

if (fill) {
  let filled = 0;
  const byFile = new Map();
  for (const o of outputs) {
    if (o.expected !== undefined && !refill) continue;
    const [file, name] = o.id.split("#");
    if (name === undefined) {
      writeFileSync(join(specRoot, file.replace(/\.yaml$/, ".expected.json")), `${show(o.output)}\n`);
      filled++;
      continue;
    }
    if (!byFile.has(file)) byFile.set(file, new Map());
    byFile.get(file).set(name, o.output);
  }
  for (const [file, pending] of byFile) {
    const path = join(specRoot, file);
    const doc = parseDocument(readFileSync(path, "utf8"));
    const vectors = doc.get("vectors");
    if (!isSeq(vectors)) continue;
    for (const node of vectors.items) {
      if (!isMap(node)) continue;
      const out = pending.get(node.get("name"));
      if (out === undefined) continue;
      node.set("expected", doc.createNode(JSON.parse(stableJson(out))));
      filled++;
    }
    writeFileSync(path, doc.toString({ lineWidth: 0, flowCollectionPadding: true }));
  }
  console.log(`${refill ? "rewrote" : "filled"} ${filled} vector(s); review the diff before committing`);
  process.exit(0);
}

let failures = 0;
const fail = (id, what) => {
  failures++;
  console.error(`FAIL ${id}\n${what}\n`);
};

for (const o of outputs) {
  if (o.expected === undefined) fail(o.id, "  pending: no expected (run with --fill and review)");
  else if (show(o.output) !== show(o.expected))
    fail(o.id, `--- expected\n${show(o.expected)}\n+++ typescript\n${show(o.output)}`);
}

if (!tsOnly) {
  const py = spawnSync(
    "uv",
    ["run", "--project", "python", "python", "-m", "viewportai.evals._conformance", specRoot],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (py.status !== 0) {
    console.error(`python implementation unavailable or crashed (exit ${py.status}):\n${py.stderr || py.error}`);
    console.error("run with --ts-only to check TypeScript alone");
    process.exit(1);
  }
  const tsLines = emitLines(outputs).trimEnd().split("\n");
  const pyLines = py.stdout.trimEnd().split("\n");
  const pyById = new Map(pyLines.map((l) => [JSON.parse(l).id, l]));
  for (const line of tsLines) {
    const { id } = JSON.parse(line);
    const other = pyById.get(id);
    if (other === undefined) fail(id, "  missing from the python output");
    else if (other !== line) {
      fail(id, `--- typescript\n${show(JSON.parse(line).output)}\n+++ python\n${show(JSON.parse(other).output)}`);
    }
    pyById.delete(id);
  }
  for (const id of pyById.keys()) fail(id, "  only in the python output");
}

const langs = tsOnly ? "typescript" : "typescript + python";
if (failures) {
  console.error(`conformance: ${failures} failure(s) across ${outputs.length} vectors (${langs})`);
  process.exit(1);
}
console.log(`conformance: ${outputs.length} vectors identical (${langs})`);
