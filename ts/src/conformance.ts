/**
 * Runs spec/conformance vectors and returns normalized outputs. Used by the hidden `viewport-evals conformance`
 * command and by scripts/conformance.mjs, which diffs this implementation against the Python one. The Python
 * package has the same function with the same output, byte for byte.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  type Clock,
  type Event,
  emit,
  type Judge,
  parseDuration,
  type SpecIssue,
  stableJson,
  systemClock,
  type Trajectory,
} from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { CaseLoadError, parseCaseFile } from "./case/load.js";
import type { Case, Expect } from "./case/types.js";
import { currentSimulatedClock } from "./clock/index.js";
import { type Agent, resolveConfig } from "./config.js";
import { type DiffVector, runDiffVector } from "./diff/conformance.js";
import { type AssertionPlugin, PLUGIN_REGISTRY } from "./expect/evaluate.js";
import { expandFakes } from "./fake-secrets.js";
import {
  caseHash,
  type Fixture,
  formatFixture,
  type Judgment,
  judgmentKey,
  memoryFixtureStore,
  parseFixture,
} from "./fixture.js";
import { type ImportVector, runImportVector } from "./import/conformance.js";
import { fakeJudge } from "./judge/index.js";
import { type ReplayVector, runReplayVector } from "./replay/conformance.js";
import { isCi, type Mode, runCase, type Verdict } from "./run/runner.js";
import { CONFORMANCE_WORLDS, runWorldVector, type WorldVector } from "./world/conformance.js";

export const CONFORMANCE_PLUGINS: Readonly<Record<string, AssertionPlugin>> = {
  "conformance/pass": () => true,
  "conformance/fail": () => false,
  "conformance/throw": () => {
    throw new Error("kaput");
  },
  "conformance/options": ({ options }) => {
    const o = (options ?? {}) as { pass?: boolean; message?: string };
    return o.message === undefined ? { passed: o.pass === true } : { passed: o.pass === true, message: o.message };
  },
};

/** A frozen clock: every timestamp is 2026-01-01T00:00:00.000Z and every wall-clock latency is 0. Waits are real. */
const FROZEN: Clock = { now: () => Date.UTC(2026, 0, 1), sleep: (ms, signal) => systemClock.sleep(ms, signal) };
const FIXTURE_PATH = "conformance/__fixtures__/v.fixture.json";

/** The verdict without timing, file, mode and trajectories. */
export function normalizeVerdict(v: Verdict): Record<string, unknown> {
  const { duration_ms: _d, file: _f, mode: _m, ...rest } = v;
  return { ...rest, runs: v.runs.map(({ trajectory: _t, ...r }) => r) };
}

/** A scripted judge: verdicts consumed in order (`judge: [{ passed, score?, reason? }]`). */
type JudgeScript = Array<{ passed: boolean; score?: number; reason?: string }>;
const judgesFor = (script: JudgeScript | undefined): Record<string, Judge> =>
  script ? { default: fakeJudge(script) } : {};

interface VerdictVector {
  name: string;
  judge?: JudgeScript;
  expect?: Expect;
  case?: Case;
  trajectories?: Trajectory[];
  expected?: unknown;
}

function caseOf(v: { expect?: Expect; case?: Case }): Case {
  return v.case ?? { id: "v", input: "x", expect: v.expect ?? {} };
}

function validated(c: Case, label: string): Case {
  const [loaded] = parseCaseFile(stableJson(c), `${label}.yaml`);
  return (loaded as { case: Case }).case;
}

async function runVerdictVector(file: Record<string, unknown>, v: VerdictVector): Promise<unknown> {
  const trajectories = v.trajectories ?? (file.trajectories as Trajectory[] | undefined) ?? [];
  const c = { ...validated(caseOf(v), "v"), runs: Math.max(1, trajectories.length) };
  const config = resolveConfig({
    pricing: file.prices as Record<string, never> | undefined,
    assertions: CONFORMANCE_PLUGINS,
    worlds: CONFORMANCE_WORLDS,
  });
  const store = memoryFixtureStore({
    [FIXTURE_PATH]: { id: c.id, runs: trajectories.map((trajectory) => ({ trajectory })) },
  });
  const verdict = await runCase(
    { case: c, file: "conformance/v.yaml", index: 0 },
    { mode: "rescore", config, store, ci: false, clock: FROZEN },
  );
  return normalizeVerdict(verdict);
}

interface ScriptStep {
  /** World tool calls made first, through `input.worlds`; errors are swallowed as a framework would. */
  calls?: Array<{ world: string; tool: string; args?: unknown }>;
  output?: unknown;
  events?: Event[];
  crash?: { type: string; message: string };
  /** Await this much simulated time (a patched setTimeout) before the events. */
  wait?: string;
  /** Background work: emit `events` after `after` of simulated time. */
  later?: { after: string; events?: Event[] };
}

/** On a case clock, a scripted event without `started_at` gets the simulated now. */
const stamped = (e: Event): Event => {
  const clock = currentSimulatedClock();
  return clock === undefined || e.started_at !== undefined ? e : { ...e, started_at: clock.iso() };
};

const TIMELINE_KEYS = [
  "type",
  "tool_name",
  "episode_id",
  "turn",
  "started_at",
  "wait_id",
  "wait_for",
  "until",
  "waited_ms",
] as const;

interface CachedJudgment extends Judgment {
  rubric: string;
  threshold?: number;
  value: unknown;
}

interface RunnerVector {
  name: string;
  mode: Mode;
  env?: Record<string, string>;
  case: Case;
  /** `cached_judgments` are authored as a list and keyed with `judgmentKey`, like a real fixture. */
  fixture?: Partial<Fixture> & { hash_from_case?: boolean; cached_judgments?: CachedJudgment[] };
  agent?: ScriptStep[];
  judge?: JudgeScript;
  /** Add `inputs` (per agent call) and `timeline` (per run) to the output. */
  trace?: boolean;
  expected?: unknown;
}

async function runRunnerVector(v: RunnerVector): Promise<unknown> {
  const c = validated(v.case, "v");
  const steps = [...(v.agent ?? [])];
  let calls = 0;
  const inputs: unknown[] = [];
  const agent: Agent = async (input) => {
    calls++;
    inputs.push({ episode: input.episode, turn: input.turn, prompt: input.prompt, event: input.event });
    const step = steps.shift();
    if (!step) throw Object.assign(new Error("script exhausted"), { name: "ScriptExhausted" });
    if (step.later) {
      const later = step.later;
      setTimeout(() => {
        for (const e of later.events ?? []) emit(stamped(e));
      }, parseDuration(later.after));
    }
    if (step.wait !== undefined) {
      const ms = parseDuration(step.wait);
      await new Promise<void>((r) => setTimeout(r, ms));
    }
    for (const c of step.calls ?? []) {
      try {
        await input.worlds[c.world]?.tool(c.tool).execute(c.args ?? {});
      } catch {
        // A framework hands tool errors to the model; the script swallows them the same way.
      }
    }
    for (const e of step.events ?? []) emit(stamped(e));
    if (step.crash) throw Object.assign(new Error(step.crash.message), { name: step.crash.type });
    return step.output;
  };
  const files: Record<string, Fixture> = {};
  if (v.fixture) {
    const { hash_from_case, cached_judgments, ...rest } = v.fixture;
    const judgments: Record<string, Judgment> = {};
    for (const { rubric, threshold, value, ...j } of cached_judgments ?? []) {
      judgments[judgmentKey(j.judge, rubric, threshold, value)] = j;
    }
    files[FIXTURE_PATH] = {
      id: c.id,
      runs: [],
      ...rest,
      ...(hash_from_case ? { case_hash: caseHash(c) } : {}),
      ...(cached_judgments ? { judgments } : {}),
    } as Fixture;
  }
  const store = memoryFixtureStore(files);
  const before = store.files.get(FIXTURE_PATH);
  const config = resolveConfig({
    agent,
    assertions: CONFORMANCE_PLUGINS,
    judges: judgesFor(v.judge),
    worlds: CONFORMANCE_WORLDS,
  });
  const ci = isCi(v.env ?? {});
  const verdict = await runCase(
    { case: c, file: "conformance/v.yaml", index: 0 },
    { mode: v.mode, config, store, ci, clock: FROZEN },
  );
  const after = store.files.get(FIXTURE_PATH);
  const out: Record<string, unknown> = { verdict: normalizeVerdict(verdict), calls, fixture_written: after !== before };
  if (after !== before && after !== undefined) out.fixture = fixtureView(after);
  if (v.trace) {
    out.inputs = inputs;
    out.timeline = verdict.runs.map((r) =>
      (r.trajectory?.events ?? []).map((ev) => {
        const e = ev as unknown as Record<string, unknown>;
        const view: Record<string, unknown> = {};
        for (const k of TIMELINE_KEYS) if (e[k] !== undefined) view[k] = e[k];
        return view;
      }),
    );
  }
  return out;
}

/** What a vector pins about a written fixture: shape and recorded data, not timestamps or versions. */
function fixtureView(f: Fixture): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: f.id,
    case_hash: f.case_hash ?? null,
    runs: f.runs.map((r) => ({
      output: r.trajectory.output ?? null,
      events: r.trajectory.events.map((e) => e.type),
      error: r.trajectory.error ?? null,
      ...(r.source !== undefined ? { source: r.source } : {}),
      ...(r.baseline !== undefined ? { baseline: r.baseline.events.map((e) => e.type) } : {}),
    })),
  };
  if (f.judgments) out.judgments = f.judgments;
  return out;
}

function issueView(i: SpecIssue): Record<string, unknown> {
  const out: Record<string, unknown> = { code: i.code, path: i.path, message: i.message };
  if (i.suggestion !== undefined) out.suggestion = i.suggestion;
  if (i.line !== undefined) out.line = i.line;
  if (i.column !== undefined) out.column = i.column;
  return out;
}

async function runLoadVector(text: string, name: string): Promise<unknown> {
  try {
    const loaded = parseCaseFile(text, name);
    const warnings = loaded.flatMap((l) => l.warnings ?? []).map(issueView);
    return warnings.length ? { cases: loaded.map((l) => l.case), warnings } : { cases: loaded.map((l) => l.case) };
  } catch (err) {
    if (err instanceof CaseLoadError || (err instanceof Error && "issues" in err)) {
      return { issues: (err as { issues: SpecIssue[] }).issues.map(issueView) };
    }
    throw err;
  }
}

export interface VectorOutput {
  /** `verdicts/tools-sequence.yaml#called reports what is missing`. */
  id: string;
  output: unknown;
  expected?: unknown;
}

async function yamlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await yamlFiles(p)));
    else if (entry.name.endsWith(".yaml") && entry.name !== "README.yaml") out.push(p);
  }
  return out.sort();
}

async function jsonFiles(dir: string): Promise<string[]> {
  return (await readdir(dir))
    .filter((n) => n.endsWith(".fixture.json"))
    .map((n) => join(dir, n))
    .sort();
}

/** Run every vector under `root` (spec/conformance) and return outputs in a stable order. */
export async function runConformance(root: string): Promise<VectorOutput[]> {
  const registry = PLUGIN_REGISTRY.label;
  PLUGIN_REGISTRY.label = "conformance: plugins come from the harness"; // the same evals.plugin_not_found text in both
  try {
    return await runAll(root);
  } finally {
    PLUGIN_REGISTRY.label = registry;
  }
}

async function runAll(root: string): Promise<VectorOutput[]> {
  const out: VectorOutput[] = [];
  for (const kind of ["verdicts", "runner", "worlds", "diff", "import", "replay"] as const) {
    for (const path of await yamlFiles(join(root, kind)).catch(() => [])) {
      const rel = relative(root, path).split("\\").join("/");
      const file = expandFakes(loadYaml(await readFile(path, "utf8"), { file: rel }).value) as Record<string, unknown>;
      for (const v of (file.vectors as Array<
        VerdictVector & RunnerVector & WorldVector & DiffVector & ImportVector & ReplayVector
      >) ?? []) {
        const output =
          kind === "verdicts"
            ? await runVerdictVector(file, v)
            : kind === "runner"
              ? await runRunnerVector(v)
              : kind === "diff"
                ? runDiffVector(v)
                : kind === "import"
                  ? await runImportVector(path, v)
                  : kind === "replay"
                    ? runReplayVector(v)
                    : await runWorldVector(v);
        out.push({ id: `${rel}#${v.name}`, output, ...(v.expected !== undefined ? { expected: v.expected } : {}) });
      }
    }
  }
  // Fixture byte round trip: read, then write with stable JSON; the output must equal the file.
  for (const path of await jsonFiles(join(root, "fixtures")).catch(() => [])) {
    const rel = relative(root, path).split("\\").join("/");
    const text = await readFile(path, "utf8");
    out.push({ id: rel, output: formatFixture(parseFixture(text, rel)), expected: text });
  }
  for (const sub of ["valid", "invalid"]) {
    for (const path of await yamlFiles(join(root, "load", sub)).catch(() => [])) {
      const rel = relative(root, path).split("\\").join("/");
      const name = rel.split("/").pop() as string;
      const output = await runLoadVector(await readFile(path, "utf8"), name);
      let expected: unknown;
      try {
        expected = JSON.parse(await readFile(path.replace(/\.yaml$/, ".expected.json"), "utf8"));
      } catch {
        expected = undefined;
      }
      out.push({ id: rel, output, ...(expected !== undefined ? { expected } : {}) });
    }
  }
  return out;
}

/** One line of JSON per vector: what the cross-language diff compares. */
export const emitLines = (outputs: readonly VectorOutput[]): string =>
  `${outputs.map((o) => stableJson({ id: o.id, output: o.output })).join("\n")}\n`;
