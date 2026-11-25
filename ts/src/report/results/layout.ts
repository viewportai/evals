/**
 * The results directory layout (DESIGN 20.7, 20.10), shared by the writer, `results reindex` and the `ui` server.
 * Python's `viewportai.evals.results` uses the same names, so a TypeScript run and a Python run can share a dir.
 *
 * ```
 * <dir>/index.json                                    evals/index/v1 kind runs: newest 500, newest first
 * <dir>/index-<k>.json                                older pages
 * <dir>/.index.lock                                   exclusive lock while the runs index is rewritten
 * <dir>/<run>/run.json                                evals/run/v1
 * <dir>/<run>/report.json                             evals/report/v1, at the end
 * <dir>/<run>/index.json                              evals/index/v1 kind cases
 * <dir>/<run>/cases/<case>/verdict.json               evals/verdict/v1, no timing fields
 * <dir>/<run>/cases/<case>/index.json                 evals/index/v1 kind attempts
 * <dir>/<run>/cases/<case>/attempt-<n>.trajectory.jsonl   header line, then one event per line
 * <dir>/<run>/cases/<case>/attempt-<n>.world.json     evals/world/v1
 * <dir>/<run>/cases/<case>/attempt-<n>.invariants.json evals/invariants/v1
 * <dir>/<run>/cases/<case>/attempt-<n>.diff.json      evals/trajectory_diff/v1
 * ```
 */
import { sha256Hex } from "../../util.js";

const SCHEMA_BASE = "https://getviewport.com/schemas/evals";

export const RESULTS_SCHEMAS = {
  run: `${SCHEMA_BASE}/run/v1.json`,
  index: `${SCHEMA_BASE}/index/v1.json`,
  verdict: `${SCHEMA_BASE}/verdict/v1.json`,
  world: `${SCHEMA_BASE}/world/v1.json`,
  invariants: `${SCHEMA_BASE}/invariants/v1.json`,
  diff: `${SCHEMA_BASE}/trajectory_diff/v1.json`,
} as const;

/** Runs per page of the runs index. */
export const RUNS_PAGE_SIZE = 500;
export const LOCK_FILE = ".index.lock";
export const INDEX_FILE = "index.json";

/** A name the layout may use for a run or case directory: starts with a letter or digit, so never a dotfile. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SEGMENT_SOURCE = "[A-Za-z0-9][A-Za-z0-9._-]*";
const MAX_SEGMENT = 100;

export const isSegment = (s: string): boolean => s.length <= MAX_SEGMENT && SEGMENT.test(s);

/**
 * The directory name for a case id: the id itself when it is a safe path segment, else the id with every other
 * character replaced by `_` plus the first 12 hex digits of its sha256 (so `test_x.py::test[a/b]` stays unique).
 */
export function caseDirName(id: string): string {
  if (isSegment(id)) return id;
  const cleaned = id
    .replace(/[^A-Za-z0-9._-]/gu, "_")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return `${cleaned || "case"}-${sha256Hex(id).slice(0, 12)}`;
}

export const pagePath = (page: number): string => (page === 0 ? INDEX_FILE : `index-${page}.json`);
export const PAGE_FILE = /^index-([1-9][0-9]*)\.json$/;

export const attemptFile = (n: number, kind: "trajectory" | "world" | "invariants" | "diff"): string =>
  kind === "trajectory" ? `attempt-${n}.trajectory.jsonl` : `attempt-${n}.${kind}.json`;
export const ATTEMPT_FILE = /^attempt-([1-9][0-9]*)\.(trajectory\.jsonl|world\.json|invariants\.json|diff\.json)$/;

const LAYOUT = new RegExp(
  [
    "^index(?:-[1-9][0-9]*)?\\.json$",
    `^${SEGMENT_SOURCE}/(?:run|report|index)\\.json$`,
    `^${SEGMENT_SOURCE}/cases/${SEGMENT_SOURCE}/(?:verdict|index)\\.json$`,
    `^${SEGMENT_SOURCE}/cases/${SEGMENT_SOURCE}/attempt-[1-9][0-9]*\\.(?:trajectory\\.jsonl|world\\.json|invariants\\.json|diff\\.json)$`,
  ].join("|"),
);

/**
 * True when `rel` (a `/`-separated path relative to the results dir) names a file of the layout. Everything else,
 * including dotfiles, the lock, temp files, `..` and any HTML or script, is refused by every server.
 */
export function isResultsPath(rel: string): boolean {
  if (!LAYOUT.test(rel)) return false;
  return rel.split("/").every((s) => s.length <= MAX_SEGMENT && !s.startsWith("."));
}

/** `application/x-ndjson` for `.jsonl`, `application/json` for `.json`. */
export const resultsContentType = (rel: string): string =>
  rel.endsWith(".jsonl") ? "application/x-ndjson" : "application/json";
