/**
 * Load case files by glob (default `evals/**\/*.yaml`). Every file is read and validated before anything runs;
 * all issues across all files are reported together, and ids must be unique across the invocation.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { SpecError, type SpecIssue } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { glob, globSync } from "tinyglobby";
import { posixRelative, toPosix } from "../paths.js";
import { didYouMean, isPlainObject } from "../util.js";
import { CaseLoadError, checkUniqueIds, type LoadedCase, parseCaseFile } from "./load.js";

export const DEFAULT_CASES = "evals/**/*.yaml";

export interface LoadCasesOptions {
  /**
   * Base directory for globs. Default: the working directory. Each case's `file` is relative to the working
   * directory, with `/` separators on every OS (it is printed and stored in verdicts and results).
   */
  cwd?: string;
  /**
   * Called for a skipped file that looks like a mistyped case (`inputs:`, or `expect` without `input`). Default:
   * `process.emitWarning` with type `ViewportEvalsWarning` and code `evals.not_a_case_file`.
   */
  onWarning?: (message: string) => void;
}

/** What a `$schema` URL contains when it names the case schema (`https://getviewport.com/schemas/evals/case/v1.json`). */
export const CASE_SCHEMA_MARK = "/schemas/evals/case/";
const CASE_KEY = /^(input|cases)[ \t]*:/m;
const CASE_SCHEMA_LINE = /^["']?\$schema["']?[ \t]*:.*\/schemas\/evals\/case\//m;
const GLOB = /[*?[{\\]/;

/** The document's top-level mapping, `null` when it is not one; throws `SpecError` when it does not parse. */
function topLevel(text: string): Record<string, unknown> | null {
  const doc: unknown = loadYaml(text).value;
  return isPlainObject(doc) ? doc : null;
}

/**
 * Whether YAML text is a Viewport case file: its `$schema` names the case schema, or it has the shape of one (a
 * top-level `input`, which `id` plus `input` also has, or a suite's `cases`). Other YAML (another tool's config, a
 * different case format) is not. Text that does not parse is judged by its top-level keys, so a broken case file
 * still reports its error. Same rule as Python's `is_case_document`.
 */
export function isCaseDocument(text: string): boolean {
  let d: Record<string, unknown> | null;
  try {
    d = topLevel(text);
  } catch (err) {
    if (err instanceof SpecError) return CASE_KEY.test(text) || CASE_SCHEMA_LINE.test(text);
    throw err;
  }
  if (d === null) return false;
  return (typeof d.$schema === "string" && d.$schema.includes(CASE_SCHEMA_MARK)) || "input" in d || "cases" in d;
}

/**
 * Why a YAML file that is not a case file looks like a mistyped one (`inputs`, `case`, or `expect` without `input`),
 * or undefined when it is plainly something else. Same text as Python's `not_a_case_hint`.
 */
export function notACaseHint(text: string): string | undefined {
  let d: Record<string, unknown> | null;
  try {
    d = topLevel(text);
  } catch (err) {
    if (err instanceof SpecError) return undefined;
    throw err;
  }
  if (d === null || isCaseDocument(text)) return undefined;
  for (const key of Object.keys(d)) {
    const near = didYouMean(key, ["input", "cases"]);
    if (near !== undefined) return `it has "${key}"; did you mean "${near}"?`;
  }
  return "expect" in d ? "it has expect but no input or cases" : undefined;
}

/**
 * The files that are case files. A file in `explicit` (given by path, not matched by a glob) is always kept, so its
 * errors are reported. A skipped file that looks like a mistyped case warns.
 */
export function caseDocuments<F extends { file: string; text: string }>(
  files: readonly F[],
  explicit: ReadonlySet<string> = new Set(),
  onWarning: (message: string) => void = (m) =>
    process.emitWarning(m, { type: "ViewportEvalsWarning", code: "evals.not_a_case_file" }),
): F[] {
  return files.filter(({ file, text }) => {
    if (explicit.has(file) || isCaseDocument(text)) return true;
    const hint = notACaseHint(text);
    if (hint !== undefined) onWarning(`${file}: skipped: not a case file? (${hint})`);
    return false;
  });
}

/** Files named by path rather than by glob, as `file` values: always loaded. */
const explicitFiles = (globs: string | readonly string[] | undefined, cwd: string): Set<string> =>
  new Set(
    (globs === undefined ? [] : typeof globs === "string" ? [globs] : [...globs])
      .filter((g) => !GLOB.test(toPosix(g)))
      .map((g) => caseFileOf(resolve(cwd, g))),
  );

const IGNORE = ["**/node_modules/**", "**/__fixtures__/**", "**/*.expected.yaml"];

/** A loaded file's `file`: relative to the working directory, POSIX. Sorting POSIX paths keeps case order the same on every OS. */
const caseFileOf = (p: string): string => posixRelative(process.cwd(), p) || toPosix(p);
const sorted = (paths: string[]): string[] => paths.map((p) => toPosix(p)).sort();

function parseAll(files: ReadonlyArray<{ file: string; text: string }>): LoadedCase[] {
  const out: LoadedCase[] = [];
  const issues: SpecIssue[] = [];
  for (const { file, text } of files) {
    try {
      out.push(...parseCaseFile(text, file));
    } catch (err) {
      if (err instanceof SpecError) issues.push(...err.issues.map((i) => (i.file === undefined ? { ...i, file } : i)));
      else throw err;
    }
  }
  if (issues.length) throw new CaseLoadError(issues, { code: "evals.case_invalid", subject: "cases" });
  checkUniqueIds(out);
  return out;
}

/**
 * Globs always use `/`. A backslash in a glob is an escape, so a Windows path such as `C:\proj\evals\a.yaml` (a
 * case file passed by path) would match nothing; under win32 backslashes are separators and become `/`.
 */
const patterns = (globs: string | readonly string[] | undefined): string[] =>
  (globs === undefined ? [DEFAULT_CASES] : typeof globs === "string" ? [globs] : [...globs]).map((g) => toPosix(g));

/**
 * Find, read and validate case files. Files are sorted, so case order is stable. YAML matched by a glob that is not a
 * case file (another tool's config) is skipped; a file given by path always loads.
 */
export async function loadCases(
  globs?: string | readonly string[],
  options: LoadCasesOptions = {},
): Promise<LoadedCase[]> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const paths = sorted(await glob(patterns(globs), { cwd, ignore: IGNORE, absolute: true }));
  const files = await Promise.all(paths.map(async (p) => ({ file: caseFileOf(p), text: await readFile(p, "utf8") })));
  return parseAll(caseDocuments(files, explicitFiles(globs, cwd), options.onWarning));
}

/** `loadCases`, synchronously (for test collection, which cannot await). */
export function loadCasesSync(globs?: string | readonly string[], options: LoadCasesOptions = {}): LoadedCase[] {
  const cwd = resolve(options.cwd ?? process.cwd());
  const paths = sorted(globSync(patterns(globs), { cwd, ignore: IGNORE, absolute: true }));
  const files = paths.map((p) => ({ file: caseFileOf(p), text: readFileSync(p, "utf8") }));
  return parseAll(caseDocuments(files, explicitFiles(globs, cwd), options.onWarning));
}
