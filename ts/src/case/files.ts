/**
 * Load case files by glob (default `evals/**\/*.yaml`). Every file is read and validated before anything runs;
 * all issues across all files are reported together, and ids must be unique across the invocation.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { SpecError, type SpecIssue } from "@viewportai/core";
import { glob, globSync } from "tinyglobby";
import { posixRelative, toPosix } from "../paths.js";
import { CaseLoadError, checkUniqueIds, type LoadedCase, parseCaseFile } from "./load.js";

export const DEFAULT_CASES = "evals/**/*.yaml";

export interface LoadCasesOptions {
  /**
   * Base directory for globs. Default: the working directory. Each case's `file` is relative to the working
   * directory, with `/` separators on every OS (it is printed and stored in verdicts and results).
   */
  cwd?: string;
}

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

/** Find, read and validate case files. Files are sorted, so case order is stable. */
export async function loadCases(
  globs?: string | readonly string[],
  options: LoadCasesOptions = {},
): Promise<LoadedCase[]> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const paths = sorted(await glob(patterns(globs), { cwd, ignore: IGNORE, absolute: true }));
  const files = await Promise.all(paths.map(async (p) => ({ file: caseFileOf(p), text: await readFile(p, "utf8") })));
  return parseAll(files);
}

/** `loadCases`, synchronously (for test collection, which cannot await). */
export function loadCasesSync(globs?: string | readonly string[], options: LoadCasesOptions = {}): LoadedCase[] {
  const cwd = resolve(options.cwd ?? process.cwd());
  const paths = sorted(globSync(patterns(globs), { cwd, ignore: IGNORE, absolute: true }));
  return parseAll(paths.map((p) => ({ file: caseFileOf(p), text: readFileSync(p, "utf8") })));
}
