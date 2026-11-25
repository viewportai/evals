import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { glob } from "tinyglobby";
import { parseDocument } from "yaml";
import type { ZodError } from "zod";
import { CaseFileSchema, type Case, type CaseDefaults, type Expect } from "./schema.js";

export interface LoadedCase {
  case: Case;
  /** Absolute path of the YAML file. */
  file: string;
  /** Absolute path of the fixture for replay and record. */
  fixturePath: string;
}

export class CaseLoadError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file}\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "CaseLoadError";
  }
}

export interface LoadOptions {
  cwd?: string;
  fixturesDir?: string;
}

function formatZod(err: ZodError): string[] {
  return err.issues.map((i) => {
    const path = i.path.length ? i.path.join(".") : "(root)";
    return `${path}: ${i.message}`;
  });
}

function mergeExpect(base: Expect | undefined, own: Expect): Expect {
  if (!base) return own;
  const merged: Expect = { ...base, ...own };
  if (base.budget && own.budget) merged.budget = { ...base.budget, ...own.budget };
  if (base.custom && own.custom) merged.custom = [...base.custom, ...own.custom];
  if (base.tools && own.tools) {
    const toObj = (t: NonNullable<Expect["tools"]>) => (Array.isArray(t) ? { called: t } : t);
    merged.tools = { ...toObj(base.tools), ...toObj(own.tools) };
  }
  return merged;
}

export function applyDefaults(c: Case, d: CaseDefaults | undefined): Case {
  if (!d) return c;
  const { expect: dExpect, tags: dTags, ...rest } = d;
  const merged: Case = { ...rest, ...c, expect: mergeExpect(dExpect, c.expect) };
  const tags = [...new Set([...(dTags ?? []), ...(c.tags ?? [])])];
  if (tags.length) merged.tags = tags;
  return merged;
}

/** Parse and validate one YAML document. Exported for tests and programmatic use. */
export function parseCaseFile(text: string, file: string): Case[] {
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length) throw new CaseLoadError(file, doc.errors.map((e) => e.message));
  const parsed = CaseFileSchema.safeParse(doc.toJS());
  if (!parsed.success) throw new CaseLoadError(file, formatZod(parsed.error));
  const data = parsed.data;
  if ("cases" in data) return data.cases.map((c) => applyDefaults(c, data.defaults));
  return [data];
}

export function fixturePathFor(c: Case, file: string, fixturesDir?: string): string {
  if (c.fixture) return resolve(dirname(file), c.fixture);
  if (fixturesDir) return join(fixturesDir, `${c.id}.json`);
  return join(dirname(file), "__fixtures__", `${c.id}.json`);
}

/** Expand glob patterns, load every case file, and check that ids are unique. */
export async function loadCases(patterns: string[], opts: LoadOptions = {}): Promise<LoadedCase[]> {
  const cwd = opts.cwd ?? process.cwd();
  const files = (await glob(patterns, { cwd, absolute: true, ignore: ["**/node_modules/**"] })).sort();
  if (files.length === 0) throw new Error(`no case files match ${patterns.join(" ")}`);

  const errors: CaseLoadError[] = [];
  const out: LoadedCase[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    try {
      const cases = parseCaseFile(await readFile(file, "utf8"), relative(cwd, file));
      for (const c of cases) {
        const prev = seen.get(c.id);
        if (prev) throw new CaseLoadError(relative(cwd, file), [`duplicate case id "${c.id}" (also in ${prev})`]);
        seen.set(c.id, relative(cwd, file));
        out.push({ case: c, file, fixturePath: fixturePathFor(c, file, opts.fixturesDir) });
      }
    } catch (err) {
      if (err instanceof CaseLoadError) errors.push(err);
      else throw err;
    }
  }
  if (errors.length) {
    const e = new Error(`invalid case files:\n${errors.map((x) => x.message).join("\n")}`);
    (e as Error & { loadErrors: CaseLoadError[] }).loadErrors = errors;
    throw e;
  }
  return out;
}

export interface CaseFilter {
  tags?: string[];
  excludeTags?: string[];
  grep?: string;
}

/** Tags are OR-ed: a case runs if it has any of the requested tags. */
export function filterCases(cases: LoadedCase[], f: CaseFilter): LoadedCase[] {
  const re = f.grep ? new RegExp(f.grep, "i") : undefined;
  return cases.filter(({ case: c }) => {
    const tags = c.tags ?? [];
    if (f.tags?.length && !f.tags.some((t) => tags.includes(t))) return false;
    if (f.excludeTags?.some((t) => tags.includes(t))) return false;
    if (re && !re.test(c.id) && !re.test(c.description ?? "")) return false;
    return true;
  });
}
