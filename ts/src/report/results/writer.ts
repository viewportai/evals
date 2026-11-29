/**
 * `ResultsWriter`: writes one run into the results directory while it happens.
 *
 * 1. `start`: `<run>/run.json` with status `running`, an empty case index, the run added to the runs index.
 * 2. `caseStart`, `attemptStart`, `event`: the case index shows the case as running; each attempt's trajectory
 *    streams to `attempt-<n>.trajectory.jsonl` (header line, then whole event lines; a retry truncates it).
 * 3. `caseDone`: every attempt file is rewritten whole from the final trajectory (temp plus rename), then
 *    `world` / `invariants` files when there is data, the attempt index, `verdict.json`, and the case index.
 * 4. `end` (or `interrupt`): `report.json`, the final `run.json`, the case index, the runs index.
 *
 * Writing never fails a run: the first I/O error is reported once through `warn` and the writer stops.
 * Everything a repeat writes is the same file again (at-least-once safe, DESIGN 20.12).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { type Event, isoTimestamp, newId, stableJson } from "@viewportai/core";
import type { LoadedCase } from "../../case/load.js";
import { assertContainedSync } from "../../fixture.js";
import { VERSION } from "../../generated/spec.js";
import type { Invariant } from "../../invariants/types.js";
import type { Report, TrajectoryHeader, Verdict } from "../../run/runner.js";
import { formatJsonReport } from "../json.js";
import type { RunStartInfo } from "../types.js";
import {
  caseInvariants,
  type Doc,
  displayPath,
  documentText,
  invariantsDocument,
  trajectoryText,
  verdictDocument,
  type WorldStates,
  worldDocument,
} from "./documents.js";
import type { LockOptions } from "./fs.js";
import { writeAtomic } from "./fs.js";
import { type AttemptEntry, attemptsIndex, type CaseEntry, casesIndex, emptyCounts, upsertRun } from "./indexes.js";
import { attemptFile, caseDirName, INDEX_FILE, RESULTS_SCHEMAS } from "./layout.js";

/** The case index changes with every case; big suites rewrite it at most this often. */
const CASES_INTERVAL_MS = 250;
/** The real timers, captured at import: a simulated clock with `patch: "timers"` must not delay index writes. */
const timers = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };

export interface ResultsWriterOptions {
  /** The results directory (`results_dir`). */
  dir: string;
  /** Case files and the config file are shown relative to it, and git runs here. Default: `process.cwd()`. */
  cwd?: string;
  /** The config file; its sha256 goes into `run.json`. */
  configPath?: string;
  /** The tenant this run belongs to (`run.json` `tenant`, DESIGN 20.12). */
  tenant?: string;
  /** Read the git commit, branch and dirty flag. Default true. */
  git?: boolean;
  /** Run id. Default: a new `evr_<ulid>`. */
  runId?: string;
  /** Reports the first write failure. Default: `process.emitWarning`. */
  warn?: (message: string) => void;
  lock?: LockOptions;
}

interface AttemptState extends AttemptEntry {
  fd?: number;
  states?: Readonly<Record<string, WorldStates>>;
}

interface CaseState extends CaseEntry {
  key: string;
  invariants?: Invariant[];
  attempts: Map<number, AttemptState>;
}

const caseKey = (file: string | undefined, id: string): string => `${file ?? ""}\u0000${id}`;

function git(cwd: string): Doc | undefined {
  const run = (...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
  try {
    const out: Doc = { sha: run("rev-parse", "HEAD") };
    try {
      out.branch = run("symbolic-ref", "--short", "-q", "HEAD");
    } catch {
      // detached HEAD
    }
    out.dirty = run("status", "--porcelain", "--untracked-files=no") !== "";
    return out;
  } catch {
    return undefined;
  }
}

export class ResultsWriter {
  readonly dir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly #options: ResultsWriterOptions;
  readonly #cwd: string;
  readonly #cases = new Map<string, CaseState>();
  readonly #dirs = new Set<string>();
  #run: Doc | undefined;
  #startedMs = 0;
  #ended = false;
  #failed = false;
  #casesDirty = false;
  #casesWrittenAt = 0;
  #casesTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ResultsWriterOptions) {
    this.#options = options;
    this.#cwd = options.cwd ?? process.cwd();
    this.dir = resolve(this.#cwd, options.dir);
    this.runId = options.runId ?? newId("evr");
    this.runDir = join(this.dir, this.runId);
  }

  /** False after the first write failure. */
  get ok(): boolean {
    return !this.#failed;
  }

  /** Run `fn`, turning the first failure into one warning and disabling the writer. */
  #guard(fn: () => void): void {
    if (this.#failed) return;
    try {
      fn();
    } catch (err) {
      this.#failed = true;
      this.#closeAll();
      const message = `viewport-evals: results not written to ${this.dir} (${err instanceof Error ? err.message : String(err)}); the run continues`;
      if (this.#options.warn) this.#options.warn(message);
      else process.emitWarning(message);
    }
  }

  /**
   * Refuse a results directory inside the project that a symlinked directory (a committed `.viewport -> ~`) sends
   * outside it, as the fixture store does. A results directory configured outside the project is written as given.
   */
  #contain(): void {
    assertContainedSync(join(this.runDir, "run.json"), this.#cwd);
  }

  start(info: RunStartInfo): void {
    this.#guard(() => {
      this.#contain();
      this.#startedMs = Date.now();
      const run: Doc = {
        $schema: RESULTS_SCHEMAS.run,
        id: this.runId,
        status: "running",
        started_at: isoTimestamp(this.#startedMs),
        mode: info.mode,
        ci: info.ci,
        tool: { package: "@viewportai/evals", version: VERSION, language: "typescript" },
        cases: info.cases,
        counts: emptyCounts(),
        cases_index: INDEX_FILE,
      };
      if (this.#options.git !== false) {
        const g = git(this.#cwd);
        if (g) run.git = g;
      }
      const config = this.#options.configPath;
      if (config !== undefined) {
        run.config = {
          file: displayPath(relative(this.#cwd, resolve(this.#cwd, config)) || config),
          sha256: createHash("sha256")
            .update(readFileSync(resolve(this.#cwd, config)))
            .digest("hex"),
        };
      }
      if (this.#options.tenant !== undefined) run.tenant = this.#options.tenant;
      this.#run = run;
      mkdirSync(this.runDir, { recursive: true });
      // Again after mkdir, in case a link appeared while the directories were created.
      this.#contain();
      writeAtomic(join(this.runDir, "run.json"), documentText(run));
      this.#writeCases();
      upsertRun(this.dir, run, this.#options.lock);
    });
  }

  #state(file: string | undefined, id: string): CaseState {
    const key = caseKey(file, id);
    let s = this.#cases.get(key);
    if (!s) {
      let dir = caseDirName(id);
      for (let i = 2; this.#dirs.has(dir); i++) dir = `${caseDirName(id)}-${i}`;
      this.#dirs.add(dir);
      s = { key, id, dir, status: "running", done: false, attempts: new Map() };
      if (file !== undefined) s.file = displayPath(file, this.#cwd);
      this.#cases.set(key, s);
    }
    return s;
  }

  #caseDir(s: CaseState): string {
    return join(this.runDir, "cases", s.dir);
  }

  caseStart(c: LoadedCase): void {
    this.#guard(() => {
      const s = this.#state(c.file, c.case.id);
      const invariants = caseInvariants(c.case);
      if (invariants) s.invariants = invariants;
      s.tags = c.case.tags ?? [];
      this.#writeAttempts(s);
      this.#scheduleCases();
    });
  }

  attemptStart(c: LoadedCase, n: number, header: TrajectoryHeader): void {
    this.#guard(() => {
      const s = this.#state(c.file, c.case.id);
      const a = s.attempts.get(n) ?? { n, status: "running" };
      if (a.fd !== undefined) closeSync(a.fd);
      a.status = "running";
      this.#contain();
      mkdirSync(this.#caseDir(s), { recursive: true });
      a.fd = openSync(join(this.#caseDir(s), attemptFile(n, "trajectory")), "w");
      writeSync(a.fd, `${stableJson(header)}\n`);
      const fresh = !s.attempts.has(n);
      s.attempts.set(n, a);
      if (fresh) this.#writeAttempts(s);
    });
  }

  event(c: LoadedCase, n: number, event: Event): void {
    this.#guard(() => {
      const a = this.#cases.get(caseKey(c.file, c.case.id))?.attempts.get(n);
      if (a?.fd === undefined) return;
      let line: string;
      try {
        line = `${stableJson(event)}\n`;
      } catch {
        return; // not JSON (a function or a cycle in tool args); the final rewrite shows what the recorder kept
      }
      writeSync(a.fd, line);
      this.#flushCasesIfDue();
    });
  }

  /** The declared worlds' states for an attempt (the runner reports them after evaluating it). */
  worlds(c: LoadedCase, n: number, states: Readonly<Record<string, WorldStates>>): void {
    this.#guard(() => {
      const s = this.#state(c.file, c.case.id);
      const a = s.attempts.get(n) ?? { n, status: "running" };
      a.states = states;
      s.attempts.set(n, a);
    });
  }

  /** Write a finished case. `c` gives the case's invariants when `caseStart` was not called. */
  caseDone(v: Verdict, c?: LoadedCase): void {
    this.#guard(() => {
      const s = this.#state(v.file, v.id);
      if (c && !s.invariants) {
        const invariants = caseInvariants(c.case);
        if (invariants) s.invariants = invariants;
      }
      const dir = this.#caseDir(s);
      v.runs.forEach((r, i) => {
        const n = i + 1;
        const a = s.attempts.get(n) ?? { n, status: "running" };
        if (a.fd !== undefined) closeSync(a.fd);
        delete a.fd;
        a.status = r.passed ? "passed" : "failed";
        a.retries = r.retries;
        if (r.trajectory) {
          const t = r.trajectory;
          if (typeof t.latency_ms === "number") a.latency_ms = t.latency_ms;
          writeAtomic(join(dir, attemptFile(n, "trajectory")), trajectoryText(t));
          const world = worldDocument(t, a.states);
          if (world) writeAtomic(join(dir, attemptFile(n, "world")), documentText(world));
          a.world = world !== undefined;
          if (s.invariants) {
            writeAtomic(join(dir, attemptFile(n, "invariants")), documentText(invariantsDocument(s.invariants, t)));
            a.invariants = true;
          }
        }
        s.attempts.set(n, a);
      });
      for (const a of s.attempts.values()) {
        if (a.n <= v.runs.length) continue;
        if (a.fd !== undefined) closeSync(a.fd);
        delete a.fd;
        a.status = "incomplete";
      }
      writeAtomic(join(dir, "verdict.json"), documentText(verdictDocument(v, this.#cwd)));
      this.#writeAttempts(s);
      Object.assign(s, {
        status: v.status,
        done: true,
        tags: v.tags,
        passes: v.passes,
        required: v.required,
        total: v.total,
      });
      if (v.duration_ms !== undefined) s.duration_ms = v.duration_ms;
      this.#scheduleCases();
    });
  }

  /** Finish the run: `report.json`, the final `run.json` and every index. */
  end(report: Report): void {
    this.#finish(report);
  }

  /** The process is stopping before the run ended: mark the run and its unfinished cases. No-op after `end`. */
  interrupt(): void {
    this.#finish();
  }

  #finish(report?: Report): void {
    if (this.#ended || !this.#run) return;
    this.#ended = true;
    this.#guard(() => {
      this.#closeAll();
      const run = this.#run as Doc;
      const ended = Date.now();
      run.ended_at = isoTimestamp(ended);
      run.duration_ms = Math.max(0, ended - this.#startedMs);
      if (report) {
        writeAtomic(join(this.runDir, "report.json"), formatJsonReport(report));
        run.report = "report.json";
        run.status = report.ok ? "passed" : "failed";
        run.counts = report.counts;
        run.ok = report.ok;
        run.recorded = report.recorded;
        const order = new Map(report.verdicts.map((v, i) => [caseKey(v.file, v.id), i]));
        const sorted = [...this.#cases.values()].sort(
          (a, b) => (order.get(a.key) ?? order.size) - (order.get(b.key) ?? order.size),
        );
        this.#cases.clear();
        for (const s of sorted) this.#cases.set(s.key, s);
      } else {
        run.status = "interrupted";
        const counts = emptyCounts();
        for (const s of this.#cases.values()) {
          if (s.done) counts[s.status] = (counts[s.status] ?? 0) + 1;
          else {
            s.status = "incomplete";
            for (const a of s.attempts.values()) if (a.status === "running") a.status = "incomplete";
            this.#writeAttempts(s);
          }
        }
        run.counts = counts;
      }
      writeAtomic(join(this.runDir, "run.json"), documentText(run));
      this.#writeCases();
      upsertRun(this.dir, run, this.#options.lock);
    });
  }

  #closeAll(): void {
    timers.clear(this.#casesTimer);
    this.#casesTimer = undefined;
    for (const s of this.#cases.values()) {
      for (const a of s.attempts.values()) {
        if (a.fd === undefined) continue;
        try {
          closeSync(a.fd);
        } catch {
          // already closed
        }
        delete a.fd;
      }
    }
  }

  #writeAttempts(s: CaseState): void {
    writeAtomic(
      join(this.#caseDir(s), INDEX_FILE),
      documentText(
        attemptsIndex(
          this.runId,
          s.id,
          [...s.attempts.values()].map(({ fd: _fd, states: _states, ...a }) => a),
        ),
      ),
    );
  }

  #writeCases(): void {
    timers.clear(this.#casesTimer);
    this.#casesTimer = undefined;
    this.#casesDirty = false;
    this.#casesWrittenAt = performance.now();
    const entries = [...this.#cases.values()].map(({ key: _k, invariants: _i, attempts: _a, ...e }) => e);
    writeAtomic(join(this.runDir, INDEX_FILE), documentText(casesIndex(this.runId, entries)));
  }

  /** The case index changes with every case; rewrite it at most every 250 ms (big suites), always at the end. */
  #scheduleCases(): void {
    this.#casesDirty = true;
    this.#flushCasesIfDue();
    if (this.#casesDirty && this.#casesTimer === undefined) {
      const timer = timers.set(() => this.#guard(() => this.#casesDirty && this.#writeCases()), CASES_INTERVAL_MS);
      timer.unref?.();
      this.#casesTimer = timer;
    }
  }

  #flushCasesIfDue(): void {
    if (this.#casesDirty && performance.now() - this.#casesWrittenAt >= CASES_INTERVAL_MS) this.#writeCases();
  }
}
