/**
 * `viewport-evals migrate [globs...]`: upgrade cases and fixtures written for the pre-v1 `@viewportai/evals` format
 * (DESIGN 4.5). YAML edits keep comments and key order. Anything that cannot be translated exactly is reported, not
 * guessed. `--check` prints what would change and exits 1 if anything would.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { formatIssue, SpecError, TRAJECTORY_SCHEMA_URL } from "@viewportai/core";
import { glob } from "tinyglobby";
import { type Document, isMap, isScalar, isSeq, type Node, Pair, parseDocument, Scalar, YAMLMap, YAMLSeq } from "yaml";
import { parseCaseFile } from "../case/load.js";
import { FIXTURE_SCHEMA_URL, type Fixture, formatFixture } from "../fixture.js";
import { isPlainObject } from "../util.js";
import { parse } from "./args.js";
import { type CliIo, EXIT } from "./io.js";

export const MIGRATE_HELP = `Usage: viewport-evals migrate [globs...] [--check]

Upgrade pre-v1 case files (YAML) and fixtures (JSON) in place. Default globs: evals/**/*.yaml and
evals/**/__fixtures__/*.json. Old fixtures named <id>.json are rewritten as <id>.fixture.json.
`;

/** Operators of the old matcher language, and their v1 names where they changed. */
const OLD_OPERATORS = new Set([
  "equals",
  "contains",
  "icontains",
  "not_contains",
  "regex",
  "starts_with",
  "ends_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "length",
  "type",
  "exists",
  "schema",
  "path",
  "any_of",
  "all_of",
  "not",
  "judge",
]);
const RENAMED: Readonly<Record<string, string>> = {
  type: "is",
  path: "jsonpath",
  length: "len",
  schema: "json_schema",
};
/** Either generation's operator names, so already-migrated matchers are recognized and left alone. */
const ANY_OPERATOR = new Set([...OLD_OPERATORS, ...Object.values(RENAMED), "fields", "glob"]);

export interface MigrateNotes {
  changes: string[];
  warnings: string[];
}

const keyOf = (p: Pair): unknown => (isScalar(p.key) ? p.key.value : p.key);

function pairOf(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((p) => keyOf(p) === key) as Pair | undefined;
}

function renameKey(map: YAMLMap, from: string, to: string, at: string, notes: MigrateNotes): boolean {
  const p = pairOf(map, from);
  if (!p) return false;
  if (pairOf(map, to)) {
    notes.warnings.push(`${at}.${from}: not renamed to ${to}, which is already set`);
    return false;
  }
  if (isScalar(p.key)) p.key.value = to;
  else p.key = new Scalar(to);
  notes.changes.push(`${at}.${from} -> ${to}`);
  return true;
}

/** Rename v0 matcher operators inside a matcher node, recursively. */
export function migrateMatcher(node: unknown, at: string, notes: MigrateNotes): void {
  if (isSeq(node)) {
    for (const [i, item] of node.items.entries()) migrateMatcher(item, `${at}[${i}]`, notes);
    return;
  }
  if (!isMap(node)) return;
  const keys = node.items.map(keyOf);
  const isOperators = keys.length > 0 && keys.every((k) => typeof k === "string" && ANY_OPERATOR.has(k));
  if (!isOperators) {
    for (const p of node.items as Pair[]) migrateMatcher(p.value, `${at}.${String(keyOf(p))}`, notes);
    return;
  }
  for (const p of [...(node.items as Pair[])]) {
    const k = keyOf(p) as string;
    const here = `${at}.${k}`;
    if (k === "exists" && isScalar(p.value) && p.value.value === true) {
      notes.warnings.push(`${here}: exists: true now accepts null; add { not: { is: "null" } } if null must fail`);
    }
    if (k === "any_of" || k === "all_of") migrateMatcher(p.value, here, notes);
    else if (k === "not" || k === "contains" || k === "not_contains") migrateMatcher(p.value, here, notes);
    else if ((k === "path" || k === "jsonpath" || k === "fields") && isMap(p.value))
      for (const q of p.value.items as Pair[]) migrateMatcher(q.value, `${here}.${String(keyOf(q))}`, notes);
    if (RENAMED[k]) renameKey(node, k, RENAMED[k] as string, at, notes);
  }
}

/** Old `error: <matcher on the message string>` -> ErrorExpect `{ message: <matcher> }`. */
function migrateError(map: YAMLMap, at: string, doc: Document, notes: MigrateNotes): void {
  const p = pairOf(map, "error");
  if (!p || (isScalar(p.value) && typeof p.value.value === "boolean")) return;
  // Already an ErrorExpect ({ type?, message? }): leave it, so migrate is idempotent.
  if (
    isMap(p.value) &&
    p.value.items.length > 0 &&
    p.value.items.every((q) => keyOf(q as Pair) === "type" || keyOf(q as Pair) === "message")
  )
    return;
  migrateMatcher(p.value, `${at}.error`, notes);
  const wrapped = new YAMLMap();
  wrapped.flow = !isMap(p.value) || (p.value as YAMLMap).flow === true;
  wrapped.items.push(new Pair(doc.createNode("message"), p.value));
  p.value = wrapped;
  notes.changes.push(`${at}.error: matcher on the message -> { message: ... }`);
}

function migrateTools(tools: unknown, at: string, doc: Document, notes: MigrateNotes): void {
  if (!isMap(tools)) return;
  const calls = tools.get("calls", true);
  if (isSeq(calls)) {
    calls.items.forEach((call, i) => {
      if (!isMap(call)) return;
      const here = `${at}.calls[${i}]`;
      renameKey(call, "name", "tool_name", here, notes);
      renameKey(call, "match", "which", here, notes);
      if (pairOf(call, "nth")) {
        if (pairOf(call, "which")) {
          notes.warnings.push(`${here}: both match and nth were set; kept which (from match), dropped nth`);
          call.delete("nth");
        } else renameKey(call, "nth", "which", here, notes);
      }
      for (const k of ["args", "result"]) {
        const v = call.get(k, true);
        if (v !== undefined) migrateMatcher(v, `${here}.${k}`, notes);
      }
      migrateError(call, here, doc, notes);
    });
  }
  const order = tools.get("order", true);
  if (order !== undefined) {
    const pairs = isSeq(order) ? order.items.filter(isMap).map((m) => [m.get("before"), m.get("after")]) : [];
    tools.delete("order");
    if (pairs.length === 1 && !pairOf(tools, "in_order")) {
      const seq = doc.createNode(pairs[0]) as YAMLSeq;
      seq.flow = true;
      tools.set("in_order", seq);
      notes.changes.push(`${at}.order -> in_order`);
      notes.warnings.push(`${at}.in_order: was order (first calls only); in_order matches any subsequence, review it`);
    } else notes.warnings.push(`${at}.order: removed; rewrite it as in_order: [a, b] (v1 has no pairwise order)`);
  }
}

function migrateExpect(expect: unknown, at: string, doc: Document, notes: MigrateNotes): void {
  if (!isMap(expect)) return;
  migrateTools(expect.get("tools", true), `${at}.tools`, doc, notes);
  const budget = expect.get("budget", true);
  if (isMap(budget)) {
    for (const p of budget.items as Pair[]) {
      if (isMap(p.value) && p.value.items.length === 1 && pairOf(p.value, "max")) {
        p.value = p.value.get("max", true) as Node;
        notes.changes.push(`${at}.budget.${String(keyOf(p))}: { max: N } -> N`);
      }
    }
  }
  const output = expect.get("output", true);
  if (output !== undefined) migrateMatcher(output, `${at}.output`, notes);
  migrateError(expect, at, doc, notes);
  const custom = expect.get("custom", true);
  if (isSeq(custom)) {
    const existing: unknown = expect.get("use", true);
    const use = isSeq(existing) ? existing : new YAMLSeq();
    if (!isSeq(existing)) use.flow = custom.flow === true;
    for (const item of custom.items) {
      if (!isMap(item)) continue;
      const name = item.get("use");
      const options = item.get("with", true);
      if (options === undefined) use.items.push(doc.createNode(name));
      else {
        const m = new YAMLMap();
        m.flow = true;
        m.items.push(new Pair(doc.createNode(name), options));
        use.items.push(m);
      }
    }
    expect.delete("custom");
    expect.set("use", use);
    notes.changes.push(`${at}.custom -> use`);
  }
}

function migrateCaseMap(c: unknown, at: string, doc: Document, notes: MigrateNotes): void {
  if (!isMap(c)) return;
  const t = pairOf(c, "pass_threshold");
  if (t && isScalar(t.value) && typeof t.value.value === "number") {
    const src = (t.value as Scalar & { source?: string }).source ?? String(t.value.value);
    if (Number.isInteger(t.value.value) && !src.includes(".")) {
      if (t.value.value > 1) renameKey(c, "pass_threshold", "min_passes", at, notes);
      else if (t.value.value === 1) {
        notes.warnings.push(
          `${at}.pass_threshold: 1 meant "one run passes" before v1 and means "all runs pass" now; use min_passes: 1 for the old meaning`,
        );
      }
    }
  }
  migrateExpect(c.get("expect", true), `${at}.expect`, doc, notes);
}

/** Migrate one case file's text. Returns the new text (unchanged when nothing applies) and notes. */
export function migrateCaseText(text: string): { text: string; notes: MigrateNotes } {
  const notes: MigrateNotes = { changes: [], warnings: [] };
  const doc = parseDocument(text);
  const root = doc.contents;
  if (isMap(root) && isSeq(root.get("cases", true))) {
    migrateCaseMap(root.get("defaults", true), "defaults", doc, notes);
    for (const [i, c] of (root.get("cases", true) as unknown as YAMLSeq).items.entries())
      migrateCaseMap(c, `cases[${i}]`, doc, notes);
  } else migrateCaseMap(root, "(case)", doc, notes);
  return { text: notes.changes.length ? doc.toString({ lineWidth: 0 }) : text, notes };
}

// ---------------------------------------------------------------- fixtures

type Json = Record<string, unknown>;

function migrateEvent(e: Json): Json {
  if (e.type === "model_call") {
    const { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, stop_reason, ...rest } = e;
    const read = typeof cache_read_tokens === "number" ? cache_read_tokens : 0;
    const write = typeof cache_write_tokens === "number" ? cache_write_tokens : 0;
    // v0 input_tokens excluded cache tokens; v1 includes them (FOUNDATIONS 2.3).
    const usage: Json = {
      input_tokens: (typeof input_tokens === "number" ? input_tokens : 0) + read + write,
      output_tokens: output_tokens ?? 0,
    };
    if (cache_read_tokens !== undefined) usage.cache_read_tokens = cache_read_tokens;
    if (cache_write_tokens !== undefined) usage.cache_write_tokens = cache_write_tokens;
    if (cost !== undefined) usage.cost_usd = cost;
    return { ...rest, usage, ...(stop_reason !== undefined ? { finish_reason: stop_reason } : {}) };
  }
  if (e.type === "tool_call") {
    const { name, id, error, ...rest } = e;
    const out: Json = { ...rest, tool_name: name };
    if (id !== undefined) out.call_id = id;
    if (typeof error === "string") out.error = { type: "Error", message: error };
    return out;
  }
  return e;
}

/** A v0 fixture (`{ version: 1, case, runs: [trajectory] }`) as `evals/fixture/v1` (rescore only: no exchanges). */
export function migrateFixture(old: Json): Fixture {
  const runs = (old.runs as Json[]).map((t) => {
    const { error, meta, events, ...rest } = t;
    const trajectory: Json = { $schema: TRAJECTORY_SCHEMA_URL, ...rest, events: (events as Json[]).map(migrateEvent) };
    if (typeof error === "string") trajectory.error = { type: "Error", message: error };
    if (meta !== undefined) trajectory.attributes = meta;
    return { trajectory };
  });
  const f: Fixture = { $schema: FIXTURE_SCHEMA_URL, id: String(old.case), runs: runs as unknown as Fixture["runs"] };
  if (typeof old.recorded_at === "string") f.recorded_at = old.recorded_at;
  return f;
}

const isOldFixture = (v: unknown): v is Json =>
  isPlainObject(v) && v.version === 1 && typeof v.case === "string" && Array.isArray(v.runs);

export async function migrateCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, { check: { type: "boolean" }, help: { type: "boolean", short: "h" } });
  if (values.help) {
    io.stdout.write(MIGRATE_HELP);
    return EXIT.ok;
  }
  const globs = positionals.length ? positionals : ["evals/**/*.yaml", "evals/**/__fixtures__/*.json"];
  const files = (await glob(globs, { cwd: io.cwd, absolute: true, ignore: ["**/node_modules/**"] })).sort();
  let changed = 0;
  let manual = 0;
  const show = (p: string) => relative(io.cwd, p) || p;
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (/\.ya?ml$/i.test(file)) {
      const { text: next, notes } = migrateCaseText(text);
      for (const w of notes.warnings) io.stdout.write(`${show(file)}: warning: ${w}\n`);
      if (notes.changes.length) {
        changed++;
        io.stdout.write(`${values.check ? "would migrate" : "migrated"} ${show(file)}: ${notes.changes.join(", ")}\n`);
        if (!values.check) await writeFile(file, next);
      }
      try {
        parseCaseFile(next, show(file));
      } catch (err) {
        if (!(err instanceof SpecError)) throw err;
        manual++;
        for (const i of err.issues) io.stdout.write(`needs a manual fix: ${formatIssue(i)}\n`);
      }
    } else if (file.endsWith(".json")) {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isOldFixture(value)) continue;
      changed++;
      const target = file.endsWith(".fixture.json")
        ? file
        : join(dirname(file), `${basename(file, ".json")}.fixture.json`);
      io.stdout.write(
        `${values.check ? "would migrate" : "migrated"} ${show(file)}${target !== file ? ` -> ${show(target)}` : ""}\n`,
      );
      if (!values.check) {
        await writeFile(target, formatFixture(migrateFixture(value)));
        if (resolve(target) !== resolve(file)) await rm(file);
      }
    }
  }
  io.stdout.write(
    `${changed} file${changed === 1 ? "" : "s"} ${values.check ? "to migrate" : "migrated"}${manual ? `, ${manual} need manual fixes` : ""}\n`,
  );
  if (values.check) return changed || manual ? EXIT.failed : EXIT.ok;
  return manual ? EXIT.failed : EXIT.ok;
}
