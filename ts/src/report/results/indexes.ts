/**
 * Index files (`evals/index/v1`). The runs index (`<dir>/index.json` plus `index-<k>.json` pages) is shared by every
 * process writing to the dir, so it is only rewritten under the lock, whole, with temp plus rename. The case and
 * attempt indexes of a run belong to the process running it. `reindex` rebuilds all of them from the run dirs.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "../../util.js";
import { type Doc, documentText } from "./documents.js";
import { type LockOptions, withLock, writeAtomic } from "./fs.js";
import {
  ATTEMPT_FILE,
  attemptFile,
  caseDirName,
  INDEX_FILE,
  isSegment,
  LOCK_FILE,
  PAGE_FILE,
  pagePath,
  RESULTS_SCHEMAS,
  RUNS_PAGE_SIZE,
} from "./layout.js";

const STATUSES = ["pass", "fail", "error", "skip", "xfail", "xpass"] as const;
export const emptyCounts = (): Record<string, number> => Object.fromEntries(STATUSES.map((s) => [s, 0]));

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const isRunDoc = (v: unknown, id?: string): v is Doc =>
  isPlainObject(v) &&
  v.$schema === RESULTS_SCHEMAS.run &&
  typeof v.id === "string" &&
  (id === undefined || v.id === id);

/** The runs-index entry for a run: enough for the run list without opening `run.json`. */
export function runSummary(run: Doc): Doc {
  const id = run.id as string;
  const out: Doc = {
    id,
    path: `${id}/run.json`,
    index: `${id}/${INDEX_FILE}`,
    status: run.status,
    started_at: run.started_at,
    mode: run.mode,
    language: isPlainObject(run.tool) ? run.tool.language : undefined,
    counts: run.counts,
  };
  for (const k of ["ended_at", "duration_ms", "cases", "ok", "git", "tenant"])
    if (run[k] !== undefined) out[k] = run[k];
  return out;
}

/** Newest first: `started_at` descending, then id descending (ULIDs sort by time). */
const newestFirst = (a: Doc, b: Doc): number => {
  const as = String(a.started_at);
  const bs = String(b.started_at);
  if (as !== bs) return as < bs ? 1 : -1;
  return String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0;
};

/** Every entry across the runs index pages, or undefined when a page is unreadable (then the caller rescans). */
export function readRunsIndex(dir: string): Doc[] | undefined {
  const out: Doc[] = [];
  const seen = new Set<string>();
  for (let page = 0, path: string | undefined = INDEX_FILE; path !== undefined; page++) {
    const file = join(dir, path);
    if (page === 0 && !existsSync(file)) return [];
    const doc = readJson(file);
    if (!isPlainObject(doc) || doc.$schema !== RESULTS_SCHEMAS.index || doc.kind !== "runs") return undefined;
    if (!Array.isArray(doc.items)) return undefined;
    for (const item of doc.items) {
      if (isPlainObject(item) && typeof item.id === "string" && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    const next: unknown = doc.next;
    path = typeof next === "string" && next === pagePath(page + 1) ? next : undefined;
  }
  return out;
}

/** Rewrite every page of the runs index (call under the lock). Pages beyond the new count are removed. */
export function writeRunsIndex(dir: string, items: readonly Doc[]): void {
  const sorted = [...items].sort(newestFirst);
  const pages = Math.max(1, Math.ceil(sorted.length / RUNS_PAGE_SIZE));
  for (let page = 0; page < pages; page++) {
    const doc: Doc = {
      $schema: RESULTS_SCHEMAS.index,
      kind: "runs",
      page,
      pages,
      items: sorted.slice(page * RUNS_PAGE_SIZE, (page + 1) * RUNS_PAGE_SIZE),
    };
    if (page > 0) doc.prev = pagePath(page - 1);
    if (page + 1 < pages) doc.next = pagePath(page + 1);
    writeAtomic(join(dir, pagePath(page)), documentText(doc));
  }
  for (const name of readdirSync(dir)) {
    const m = PAGE_FILE.exec(name);
    if (m && Number(m[1]) >= pages) unlinkSync(join(dir, name));
  }
}

/** Every run dir with a readable `run.json`, as run documents. */
export function scanRuns(dir: string): Doc[] {
  if (!existsSync(dir)) return [];
  const out: Doc[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSegment(entry.name)) continue;
    const run = readJson(join(dir, entry.name, "run.json"));
    if (isRunDoc(run, entry.name)) out.push(run);
  }
  return out;
}

/** Add or replace one run in the runs index, under the lock. A missing or unreadable index is rebuilt by scanning. */
export function upsertRun(dir: string, run: Doc, lock?: LockOptions): void {
  withLock(
    dir,
    LOCK_FILE,
    () => {
      const items = readRunsIndex(dir) ?? scanRuns(dir).map(runSummary);
      const summary = runSummary(run);
      writeRunsIndex(dir, [...items.filter((x) => x.id !== summary.id), summary]);
    },
    lock,
  );
}

// ---------------------------------------------------------------- case and attempt indexes

export interface AttemptEntry {
  n: number;
  status: "running" | "passed" | "failed" | "incomplete";
  retries?: number;
  latency_ms?: number;
  world?: boolean;
  invariants?: boolean;
  diff?: boolean;
}

export function attemptsIndex(runId: string, caseId: string, attempts: readonly AttemptEntry[]): Doc {
  return {
    $schema: RESULTS_SCHEMAS.index,
    kind: "attempts",
    run: runId,
    case: caseId,
    items: [...attempts]
      .sort((a, b) => a.n - b.n)
      .map((a) => {
        const item: Doc = { n: a.n, status: a.status, trajectory: attemptFile(a.n, "trajectory") };
        if (a.retries !== undefined) item.retries = a.retries;
        if (a.latency_ms !== undefined) item.latency_ms = a.latency_ms;
        if (a.world) item.world = attemptFile(a.n, "world");
        if (a.invariants) item.invariants = attemptFile(a.n, "invariants");
        if (a.diff) item.diff = attemptFile(a.n, "diff");
        return item;
      }),
  };
}

export interface CaseEntry {
  id: string;
  dir: string;
  status: string;
  done: boolean;
  file?: string;
  tags?: readonly string[];
  passes?: number;
  required?: number;
  total?: number;
  duration_ms?: number;
}

export function casesIndex(runId: string, cases: readonly CaseEntry[]): Doc {
  return {
    $schema: RESULTS_SCHEMAS.index,
    kind: "cases",
    run: runId,
    items: cases.map((c) => {
      const item: Doc = {
        id: c.id,
        dir: `cases/${c.dir}`,
        attempts: `cases/${c.dir}/${INDEX_FILE}`,
        status: c.status,
      };
      if (c.done) item.verdict = `cases/${c.dir}/verdict.json`;
      for (const k of ["file", "tags", "passes", "required", "total", "duration_ms"] as const)
        if (c[k] !== undefined) item[k] = c[k];
      return item;
    }),
  };
}

/** The first line of a file, read in chunks (trajectories can be large). Undefined past 1 MiB or on error. */
function firstLine(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const chunks: Buffer[] = [];
    const chunk = Buffer.alloc(64 * 1024);
    for (let total = 0; total < 1024 * 1024; ) {
      const n = readSync(fd, chunk, 0, chunk.length, total);
      if (n === 0) break;
      const nl = chunk.subarray(0, n).indexOf(10);
      chunks.push(Buffer.from(chunk.subarray(0, nl < 0 ? n : nl)));
      if (nl >= 0) return Buffer.concat(chunks).toString("utf8");
      total += n;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** `latency_ms` from the header line of a trajectory JSONL file. */
function headerLatency(path: string): number | undefined {
  const line = firstLine(path);
  if (line === undefined) return undefined;
  try {
    const header: unknown = JSON.parse(line);
    return isPlainObject(header) && typeof header.latency_ms === "number" ? header.latency_ms : undefined;
  } catch {
    return undefined;
  }
}

/** Rebuild one run's case and attempt indexes from its files. Returns the number of cases. */
export function rebuildRunIndexes(dir: string, run: Doc): number {
  const runId = run.id as string;
  const runDir = join(dir, runId);
  const casesDir = join(runDir, "cases");
  const running = run.status === "running";
  const report = readJson(join(runDir, "report.json"));
  const durations = new Map<string, number>();
  const order: string[] = [];
  if (isPlainObject(report) && Array.isArray(report.verdicts)) {
    for (const v of report.verdicts) {
      if (!isPlainObject(v) || typeof v.id !== "string") continue;
      const name = caseDirName(v.id);
      order.push(name);
      if (typeof v.duration_ms === "number") durations.set(name, v.duration_ms);
    }
  }
  const names = existsSync(casesDir)
    ? readdirSync(casesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && isSegment(e.name))
        .map((e) => e.name)
        .sort()
    : [];
  const rank = (n: string): number => {
    const i = order.indexOf(n);
    return i < 0 ? order.length : i;
  };
  names.sort((a, b) => rank(a) - rank(b));
  const entries: CaseEntry[] = [];
  for (const name of names) {
    const caseDir = join(casesDir, name);
    const verdict = readJson(join(caseDir, "verdict.json"));
    const v = isPlainObject(verdict) && typeof verdict.id === "string" ? verdict : undefined;
    const runs = v && Array.isArray(v.runs) ? (v.runs as Doc[]) : [];
    const attempts = new Map<number, AttemptEntry>();
    for (const file of readdirSync(caseDir)) {
      const m = ATTEMPT_FILE.exec(file);
      if (!m) continue;
      const n = Number(m[1]);
      const result = runs[n - 1];
      const a = attempts.get(n) ?? {
        n,
        status: result ? (result.passed === true ? "passed" : "failed") : running && !v ? "running" : "incomplete",
        ...(result && typeof result.retries === "number" ? { retries: result.retries } : {}),
      };
      const kind = m[2] as string;
      if (kind === "trajectory.jsonl") {
        const latency = headerLatency(join(caseDir, file));
        if (latency !== undefined) a.latency_ms = latency;
      } else if (kind === "world.json") a.world = true;
      else if (kind === "invariants.json") a.invariants = true;
      else a.diff = true;
      attempts.set(n, a);
    }
    const id = v ? (v.id as string) : name;
    writeAtomic(join(caseDir, INDEX_FILE), documentText(attemptsIndex(runId, id, [...attempts.values()])));
    const entry: CaseEntry = {
      id,
      dir: name,
      status: v ? String(v.status) : running ? "running" : "incomplete",
      done: !!v,
    };
    if (v) {
      if (typeof v.file === "string") entry.file = v.file;
      if (Array.isArray(v.tags)) entry.tags = v.tags as string[];
      for (const k of ["passes", "required", "total"] as const) if (typeof v[k] === "number") entry[k] = v[k];
    }
    const duration = durations.get(name);
    if (duration !== undefined) entry.duration_ms = duration;
    entries.push(entry);
  }
  writeAtomic(join(runDir, INDEX_FILE), documentText(casesIndex(runId, entries)));
  return entries.length;
}

export interface ReindexResult {
  runs: number;
  cases: number;
}

/**
 * Rebuild every index from the run dirs (`viewport-evals results reindex`). Runs still `running` keep the case and
 * attempt indexes their writer maintains; only their runs-index entry is refreshed.
 */
export function reindex(dir: string, lock?: LockOptions): ReindexResult {
  return withLock(
    dir,
    LOCK_FILE,
    () => {
      const runs = scanRuns(dir);
      let cases = 0;
      for (const run of runs) if (run.status !== "running") cases += rebuildRunIndexes(dir, run);
      writeRunsIndex(dir, runs.map(runSummary));
      return { runs: runs.length, cases };
    },
    lock,
  );
}
