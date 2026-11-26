/**
 * Fixtures (`evals/fixture/v1`): everything recorded for one case or test. Written with core's stableJson
 * (sorted keys, ECMAScript numbers, 2-space indent), atomically, so diffs are minimal and parallel workers never
 * see a half-written file.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { stableJson, type Trajectory } from "@viewportai/core";
import type { Case } from "./case/types.js";
import { FixtureError } from "./errors.js";
import { VERSION } from "./generated/spec.js";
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

/** Default: `<case dir>/__fixtures__/<id>.fixture.json`, or `<fixturesDir>/<id>.fixture.json`, or the case's own `fixture`. */
export function fixturePathFor(c: Pick<Case, "id" | "fixture">, caseFile: string, fixturesDir?: string): string {
  if (c.fixture !== undefined) return resolve(dirname(caseFile), c.fixture);
  if (fixturesDir !== undefined) return join(fixturesDir, `${c.id}.fixture.json`);
  return join(dirname(caseFile), "__fixtures__", `${c.id}.fixture.json`);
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
  async write(path, fixture) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, formatFixture(fixture));
    await rename(tmp, path);
  },
};

/** An in-memory store for tests. */
export function memoryFixtureStore(
  initial: Record<string, Fixture> = {},
): FixtureStore & { files: Map<string, Fixture> } {
  const files = new Map(Object.entries(initial));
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
