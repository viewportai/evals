/**
 * `viewport-evals migrate [globs...]`: upgrade cases and fixtures written for the pre-v1 `@viewportai/evals` format
 * (DESIGN 4.5). A case file that changes is read with core's loader and rewritten in block style by `dumpYaml`: key
 * order survives, comments and flow style do not (files with nothing to migrate are left untouched). Anything that
 * cannot be translated exactly is reported, not guessed. `--check` prints what would change and exits 1 if anything
 * would.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { formatIssue, isPlainObject, type PathSegment, SpecError, TRAJECTORY_SCHEMA_URL } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { glob } from "tinyglobby";
import { parseCaseFile } from "../case/load.js";
import { FIXTURE_SCHEMA_URL, type Fixture, formatFixture } from "../fixture.js";
import { samePath, showPath, toPosix } from "../paths.js";
import { parse } from "./args.js";
import { type CliIo, EXIT } from "./io.js";
import { dumpYaml } from "./yaml-write.js";

export const MIGRATE_HELP = `Usage: viewport-evals migrate [globs...] [--check]

Upgrade pre-v1 case files (YAML) and fixtures (JSON) in place. Default globs: evals/**/*.yaml and
evals/**/__fixtures__/*.json. Old fixtures named <id>.json are rewritten as <id>.fixture.json. A migrated case file
is rewritten in block style: key order is kept, comments are not.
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

type Obj = Record<string, unknown>;

const has = (map: Obj, key: string) => Object.hasOwn(map, key);

/** Set a key as data (`__proto__` included), keeping its place when it exists and appending it otherwise. */
function put(map: Obj, key: string, value: unknown): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

function renameKey(map: Obj, from: string, to: string, at: string, notes: MigrateNotes): boolean {
  if (!has(map, from)) return false;
  if (has(map, to)) {
    notes.warnings.push(`${at}.${from}: not renamed to ${to}, which is already set`);
    return false;
  }
  // Rebuild in place so the renamed key keeps its position.
  const entries = Object.entries(map);
  for (const [k] of entries) delete map[k];
  for (const [k, v] of entries) put(map, k === from ? to : k, v);
  notes.changes.push(`${at}.${from} -> ${to}`);
  return true;
}

/** Rename v0 matcher operators inside a matcher value, recursively. */
export function migrateMatcher(node: unknown, at: string, notes: MigrateNotes): void {
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries()) migrateMatcher(item, `${at}[${i}]`, notes);
    return;
  }
  if (!isPlainObject(node)) return;
  const keys = Object.keys(node);
  const isOperators = keys.length > 0 && keys.every((k) => ANY_OPERATOR.has(k));
  if (!isOperators) {
    for (const [k, v] of Object.entries(node)) migrateMatcher(v, `${at}.${k}`, notes);
    return;
  }
  for (const k of keys) {
    const v = node[k];
    const here = `${at}.${k}`;
    if (k === "exists" && v === true) {
      notes.warnings.push(`${here}: exists: true now accepts null; add { not: { is: "null" } } if null must fail`);
    }
    if (k === "any_of" || k === "all_of") migrateMatcher(v, here, notes);
    else if (k === "not" || k === "contains" || k === "not_contains") migrateMatcher(v, here, notes);
    else if ((k === "path" || k === "jsonpath" || k === "fields") && isPlainObject(v))
      for (const [q, w] of Object.entries(v)) migrateMatcher(w, `${here}.${q}`, notes);
    if (RENAMED[k]) renameKey(node, k, RENAMED[k] as string, at, notes);
  }
}

/** Old `error: <matcher on the message string>` -> ErrorExpect `{ message: <matcher> }`. */
function migrateError(map: Obj, at: string, notes: MigrateNotes): void {
  if (!has(map, "error") || typeof map.error === "boolean") return;
  const value = map.error;
  // Already an ErrorExpect ({ type?, message? }): leave it, so migrate is idempotent.
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((k) => k === "type" || k === "message")) return;
  }
  migrateMatcher(value, `${at}.error`, notes);
  map.error = { message: value };
  notes.changes.push(`${at}.error: matcher on the message -> { message: ... }`);
}

function migrateTools(tools: unknown, at: string, notes: MigrateNotes): void {
  if (!isPlainObject(tools)) return;
  if (Array.isArray(tools.calls)) {
    tools.calls.forEach((call: unknown, i: number) => {
      if (!isPlainObject(call)) return;
      const here = `${at}.calls[${i}]`;
      renameKey(call, "name", "tool_name", here, notes);
      renameKey(call, "match", "which", here, notes);
      if (has(call, "nth")) {
        if (has(call, "which")) {
          notes.warnings.push(`${here}: both match and nth were set; kept which (from match), dropped nth`);
          delete call.nth;
        } else renameKey(call, "nth", "which", here, notes);
      }
      for (const k of ["args", "result"]) if (has(call, k)) migrateMatcher(call[k], `${here}.${k}`, notes);
      migrateError(call, here, notes);
    });
  }
  if (has(tools, "order")) {
    const order = tools.order;
    const pairs = Array.isArray(order) ? order.filter(isPlainObject).map((m) => [m.before, m.after]) : [];
    delete tools.order;
    if (pairs.length === 1 && !has(tools, "in_order")) {
      put(tools, "in_order", pairs[0]);
      notes.changes.push(`${at}.order -> in_order`);
      notes.warnings.push(`${at}.in_order: was order (first calls only); in_order matches any subsequence, review it`);
    } else notes.warnings.push(`${at}.order: removed; rewrite it as in_order: [a, b] (v1 has no pairwise order)`);
  }
}

function migrateExpect(expect: unknown, at: string, notes: MigrateNotes): void {
  if (!isPlainObject(expect)) return;
  migrateTools(expect.tools, `${at}.tools`, notes);
  const budget = expect.budget;
  if (isPlainObject(budget)) {
    for (const [k, v] of Object.entries(budget)) {
      if (isPlainObject(v) && Object.keys(v).length === 1 && has(v, "max")) {
        budget[k] = v.max;
        notes.changes.push(`${at}.budget.${k}: { max: N } -> N`);
      }
    }
  }
  if (has(expect, "output")) migrateMatcher(expect.output, `${at}.output`, notes);
  migrateError(expect, at, notes);
  const custom = expect.custom;
  if (Array.isArray(custom)) {
    const use: unknown[] = Array.isArray(expect.use) ? expect.use : [];
    for (const item of custom) {
      if (!isPlainObject(item)) continue;
      if (!has(item, "with")) use.push(item.use);
      else {
        const m: Obj = {};
        put(m, String(item.use), item.with);
        use.push(m);
      }
    }
    delete expect.custom;
    put(expect, "use", use);
    notes.changes.push(`${at}.custom -> use`);
  }
}

/** `source`: how pass_threshold was written. Core reads `4.0` as 4 too, so the text decides (`4.0` is a fraction). */
function migrateCaseMap(c: unknown, at: string, notes: MigrateNotes, source: string): void {
  if (!isPlainObject(c)) return;
  const t = c.pass_threshold;
  if (typeof t === "number" && Number.isInteger(t) && !source.includes(".")) {
    if (t > 1) renameKey(c, "pass_threshold", "min_passes", at, notes);
    else if (t === 1) {
      notes.warnings.push(
        `${at}.pass_threshold: 1 meant "one run passes" before v1 and means "all runs pass" now; use min_passes: 1 for the old meaning`,
      );
    }
  }
  migrateExpect(c.expect, `${at}.expect`, notes);
}

/**
 * Migrate one case file's text. Returns the new text (unchanged when nothing applies) and notes. A changed file is
 * rewritten in block style without its comments. Throws core's `SpecError` when the text is not valid YAML.
 */
export function migrateCaseText(text: string, file?: string): { text: string; notes: MigrateNotes } {
  const notes: MigrateNotes = { changes: [], warnings: [] };
  const doc = loadYaml(text, file !== undefined ? { file } : {});
  const root = doc.value;
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n");
  const source = (path: PathSegment[]): string => {
    const pos = doc.locate([...path, "pass_threshold"]);
    if (!pos) return "";
    return (
      Array.from(lines[pos.line - 1] ?? "")
        .slice(pos.column - 1)
        .join("")
        .split(/[ ,}#]/)[0] ?? ""
    );
  };
  if (isPlainObject(root) && Array.isArray(root.cases)) {
    migrateCaseMap(root.defaults, "defaults", notes, source(["defaults"]));
    for (const [i, c] of root.cases.entries()) migrateCaseMap(c, `cases[${i}]`, notes, source(["cases", i]));
  } else migrateCaseMap(root, "(case)", notes, source([]));
  return { text: notes.changes.length ? dumpYaml(root) : text, notes };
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
  // Globs use `/` (a Windows path passed as a glob has its separators converted); results sort as POSIX paths.
  const patterns = globs.map((g) => toPosix(g));
  const files = (await glob(patterns, { cwd: io.cwd, absolute: true, ignore: ["**/node_modules/**"] }))
    .map((f) => toPosix(f))
    .sort();
  let changed = 0;
  let manual = 0;
  const show = (p: string) => showPath(p, io.cwd);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (/\.ya?ml$/i.test(file)) {
      let migrated: ReturnType<typeof migrateCaseText>;
      try {
        migrated = migrateCaseText(text, show(file));
      } catch (err) {
        if (!(err instanceof SpecError)) throw err;
        manual++;
        for (const i of err.issues) io.stdout.write(`needs a manual fix: ${formatIssue(i)}\n`);
        continue;
      }
      const { text: next, notes } = migrated;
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
        if (!samePath(target, file)) await rm(file);
      }
    }
  }
  io.stdout.write(
    `${changed} file${changed === 1 ? "" : "s"} ${values.check ? "to migrate" : "migrated"}${manual ? `, ${manual} need manual fixes` : ""}\n`,
  );
  if (values.check) return changed || manual ? EXIT.failed : EXIT.ok;
  return manual ? EXIT.failed : EXIT.ok;
}
