/**
 * Fixtures (`evals/fixture/v1`): everything recorded for one case or test. Written with core's stableJson
 * (sorted keys, ECMAScript numbers, 2-space indent), atomically, so diffs are minimal and parallel workers never
 * see a half-written file.
 */
import { realpathSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stableJson, type Trajectory } from "@viewportai/core";
import type { Case } from "./case/types.js";
import { FixtureError } from "./errors.js";
import { VERSION } from "./generated/spec.js";
import { renameWithRetry, toPosix } from "./paths.js";
import type { Exchange } from "./replay/index.js";
import { isPlainObject, sha256Hex } from "./util.js";

export const FIXTURE_SCHEMA_URL = "https://getviewport.com/schemas/evals/fixture/v1.json";

export interface FixtureRun {
  /** `imported`: a production trace (`viewport-evals import`); its tool results are served on replay. */
  source?: "imported";
  /** The imported trajectory, kept once a run of an imported case recorded its own: the baseline it is diffed against. */
  baseline?: Trajectory;
  exchanges?: Exchange[];
  trajectory: Trajectory;
  tool_results?: Array<{ tool_name: string; key: string; result?: unknown; error?: { type: string; message: string } }>;
}

export interface Judgment {
  judge: string;
  passed: boolean;
  score?: number;
  reason?: string;
}

export interface Fixture {
  $schema?: string;
  id: string;
  case_hash?: string;
  recorded_at?: string;
  recorder?: { package: string; version: string; language: "python" | "typescript" };
  runs: FixtureRun[];
  judgments?: Record<string, Judgment>;
  [extra: string]: unknown;
}

/** The imported trajectory a fixture run stands for: kept as `baseline` once recorded, else the run itself. */
export function importedOf(r: FixtureRun | undefined): Trajectory | undefined {
  if (!r) return undefined;
  return r.baseline ?? (r.source === "imported" ? r.trajectory : undefined);
}

/** `sha256:<hex>` of canonical `{ input, agent, runs }`: what invalidates a recording. */
export function caseHash(c: Pick<Case, "input" | "agent" | "runs">): string {
  return `sha256:${sha256Hex(stableJson({ input: c.input, agent: c.agent ?? null, runs: c.runs ?? 1 }))}`;
}

/** Why a fixture cannot serve this case, or undefined when it can. */
export function staleness(c: Pick<Case, "input" | "agent" | "runs">, f: Fixture): string | undefined {
  if (f.case_hash !== undefined && f.case_hash !== caseHash(c)) return "the case input, agent or runs changed";
  const runs = c.runs ?? 1;
  if (f.runs.length < runs)
    return `${f.runs.length} recorded run${f.runs.length === 1 ? "" : "s"}, case asks for ${runs}`;
  return undefined;
}

/**
 * Default: `<case dir>/__fixtures__/<id>.fixture.json`, or `<fixturesDir>/<id>.fixture.json`, or the case's own
 * `fixture`. Always POSIX: the path is a store key and is printed in messages, so it reads the same on every OS
 * (Windows file APIs accept `/`).
 */
export function fixturePathFor(c: Pick<Case, "id" | "fixture">, caseFile: string, fixturesDir?: string): string {
  if (c.fixture !== undefined) return toPosix(resolve(dirname(caseFile), c.fixture));
  if (fixturesDir !== undefined) return toPosix(join(fixturesDir, `${c.id}.fixture.json`));
  return toPosix(join(dirname(caseFile), "__fixtures__", `${c.id}.fixture.json`));
}

/** Where to read and write fixtures. Files by default; pluggable (object storage, a database). */
export interface FixtureStore {
  read(path: string): Promise<Fixture | undefined>;
  write(path: string, fixture: Fixture): Promise<void>;
}

export function parseFixture(text: string, path: string): Fixture {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new FixtureError("evals.fixture_invalid", `${path}: not valid JSON`, { cause: err });
  }
  if (!isPlainObject(value) || typeof value.id !== "string" || !Array.isArray(value.runs)) {
    throw new FixtureError("evals.fixture_invalid", `${path}: expected { id, runs: [...] } (evals/fixture/v1)`);
  }
  value.runs.forEach((r, i) => {
    if (!isPlainObject(r) || !isPlainObject(r.trajectory) || !Array.isArray(r.trajectory.events)) {
      throw new FixtureError(
        "evals.fixture_invalid",
        `${path}: runs[${i}].trajectory must be a trajectory with events`,
      );
    }
  });
  return value as Fixture;
}

/** The text a fixture is written as: stable JSON, 2-space indent, trailing newline. */
export const formatFixture = (f: Fixture): string => `${stableJson(f, { indent: 2 })}\n`;

const outside = (root: string, p: string): boolean => {
  const rel = relative(root, p);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

/** The real path of `dir`: its nearest existing ancestor resolved, plus the parts that do not exist yet. */
function realDir(dir: string): string {
  const rest: string[] = [];
  let at = dir;
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch (err) {
      const parent = dirname(at);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === at) throw err;
      rest.unshift(basename(at));
      at = parent;
    }
  }
}

/**
 * Refuse a path inside the project (a fixture, an imported case, a results file) whose directory really lives outside
 * it, through a symlinked directory (a cloned repo can commit `__fixtures__ -> ~/.ssh` or `.viewport -> ~`). A path
 * outside the project is an explicit choice and is written as given; the file itself is replaced by rename, which
 * never writes through a symlink. `assertContained` is the same check for async callers.
 */
export function assertContainedSync(path: string, root: string): void {
  const base = resolve(root);
  const target = resolve(path);
  if (outside(base, target)) return;
  const realBase = realDir(base);
  const real = realDir(dirname(target));
  if (outside(realBase, real)) {
    throw new FixtureError(
      "evals.fixture_invalid",
      `${path}: not writing outside the project: its directory resolves to ${real}, outside ${realBase} (a symlinked directory?)`,
    );
  }
}

/** `assertContainedSync` for async callers. */
export async function assertContained(path: string, root: string): Promise<void> {
  assertContainedSync(path, root);
}

/**
 * Fixtures as files, written atomically (temp file plus rename), kept inside `root` (default: the working directory
 * at write time) as `assertContained` describes. The runner uses the config's `rootDir`.
 */
export function fileFixtureStoreAt(root?: string): FixtureStore {
  return {
    read: (path) => fileFixtureStore.read(path),
    async write(path, fixture) {
      const base = root ?? process.cwd();
      // Before mkdir, which would create directories through the link, and after, in case one appeared.
      await assertContained(path, base);
      await mkdir(dirname(path), { recursive: true });
      await assertContained(path, base);
      await writeFixtureFile(path, fixture);
    },
  };
}

async function writeFixtureFile(path: string, fixture: Fixture): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, formatFixture(fixture));
  try {
    await renameWithRetry(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export const fileFixtureStore: FixtureStore = {
  async read(path) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    return parseFixture(text, path);
  },
  write: (path, fixture) => fileFixtureStoreAt().write(path, fixture),
};

/** A Map keyed by POSIX path: `files.get(join(dir, "a.fixture.json"))` finds the entry on Windows too. */
export class PosixKeyMap<V> extends Map<string, V> {
  constructor(entries?: Iterable<readonly [string, V]>) {
    super();
    for (const [k, v] of entries ?? []) this.set(k, v);
  }
  override get(key: string): V | undefined {
    return super.get(toPosix(key));
  }
  override set(key: string, value: V): this {
    return super.set(toPosix(key), value);
  }
  override has(key: string): boolean {
    return super.has(toPosix(key));
  }
  override delete(key: string): boolean {
    return super.delete(toPosix(key));
  }
}

/** An in-memory store for tests. Keys are POSIX paths, so `C:\p\a.fixture.json` and `C:/p/a.fixture.json` are one entry. */
export function memoryFixtureStore(
  initial: Record<string, Fixture> = {},
): FixtureStore & { files: Map<string, Fixture> } {
  const files = new PosixKeyMap(Object.entries(initial));
  return {
    files,
    async read(path) {
      return files.get(path);
    },
    async write(path, fixture) {
      files.set(path, JSON.parse(formatFixture(fixture)) as Fixture);
    },
  };
}

export function newFixture(
  c: Pick<Case, "id" | "input" | "agent" | "runs">,
  runs: FixtureRun[],
  recordedAt: string,
  judgments?: Record<string, Judgment>,
): Fixture {
  const f: Fixture = {
    $schema: FIXTURE_SCHEMA_URL,
    id: c.id,
    case_hash: caseHash(c),
    recorded_at: recordedAt,
    recorder: { package: "@viewportai/evals", version: VERSION, language: "typescript" },
    runs,
  };
  if (judgments && Object.keys(judgments).length) f.judgments = judgments;
  return f;
}

/** Cache key for a judge verdict: the judge, the rubric and threshold, and the value judged. */
export const judgmentKey = (judge: string, rubric: string, threshold: number | undefined, value: unknown): string =>
  `sha256:${sha256Hex(stableJson({ judge, rubric, threshold: threshold ?? null, value: value === undefined ? null : value }))}`;
