/**
 * The runner: modes, repetitions, thresholds, retries, timeouts, fixtures and verdicts. Python's runner has the
 * same semantics, pinned by spec/conformance/runner.
 *
 * | mode    | agent code | models                                   |
 * |---------|------------|------------------------------------------|
 * | replay  | runs       | served from the fixture's exchanges       |
 * | auto    | runs       | replay when recorded, record when missing |
 * | record  | runs       | real; fixture rewritten                   |
 * | rescore | no         | none; stored trajectories re-evaluated    |
 * | live    | runs       | real; nothing written                     |
 */
import {
  type Clock,
  canonicalJson,
  compareCodePoints,
  trace as coreTrace,
  type ErrorInfo,
  type Event,
  formatDuration,
  type IdGenerator,
  isoTimestamp,
  type Judge,
  type JudgeRequest,
  parseDuration,
  type Sink,
  stableJson,
  systemClock,
  type Tool,
  TRAJECTORY_SCHEMA_URL,
  type Trajectory,
  TrajectoryRecorder,
  toErrorInfo,
  ViewportError,
  withSink,
  withToolServer,
} from "@viewportai/core";
import type { LoadedCase } from "../case/load.js";
import type { Case, ChatMessage, Expect, ScriptStep } from "../case/types.js";
import { runOnClock, SimulatedClock, toolBusySink, wallSleep } from "../clock/index.js";
import { type Agent, type CaseInput, loadConfig, type ResolvedConfig, resolveAgent, resolveWorld } from "../config.js";
import { ViewportEvalsError } from "../errors.js";
import { assertBaseline } from "../expect/baseline.js";
import { type AssertionResult, evaluate, MODEL_ATTRIBUTE, readsTrajectory } from "../expect/evaluate.js";
import {
  type Fixture,
  type FixtureRun,
  type FixtureStore,
  fileFixtureStore,
  fileFixtureStoreAt,
  fixturePathFor,
  importedOf,
  type Judgment,
  judgmentKey,
  newFixture,
  staleness,
} from "../fixture.js";
import { unionInvariants } from "../invariants/load.js";
import type { Invariant } from "../invariants/types.js";
import { classifyFlake, type Flake, flakeCounts, type ModelRow, modelSummary } from "../matrix.js";
import { msg } from "../messages.js";
import { trajectoryCost } from "../pricing.js";
import {
  blockedTargets,
  maskEvent,
  maskedPaths,
  maskHeader,
  maskSecrets,
  maskTrajectory,
  outsideReplay,
  ReplaySession,
  warnMasked,
  withReplay,
} from "../replay/index.js";
import { RecordedTools, type ToolMiss } from "../replay/tools.js";
import { combineReporters } from "../report/index.js";
import { type ResultsReporter, resultsReporter } from "../report/results/reporter.js";
import type { Reporter } from "../report/types.js";
import { DEFAULT_MAX_TURNS, nextMessage, simulatedMessage, type UserTurn } from "../simulate.js";
import { dedupeEvents } from "../trace/dedupe.js";
import { instrument, withInstrumentation } from "../trace/instrument.js";
import { latencyMs, modelCalls, tokenTotals, toolNames } from "../trajectory.js";
import { isPlainObject } from "../util.js";
import { rebuildState } from "../world/expect.js";
import type { AnyWorld, WorldInstance } from "../world/world.js";

/** A registered factory instead of the agent itself is the common mistake: say so instead of failing to serialize. */
export const AGENT_RETURNED_FUNCTION =
  "the agent returned a function, not its output: `agent` must name the function that runs a case (prompt -> str, or CaseInput -> output), not a factory that builds one";

export type Mode = "auto" | "replay" | "record" | "rescore" | "live";
export const MODES: readonly Mode[] = ["auto", "replay", "record", "rescore", "live"];
export type Status = "pass" | "fail" | "error" | "skip" | "xfail" | "xpass";

export interface RunStats {
  tools: string[];
  model_calls: number;
  tokens: number;
  cost_usd: number | null;
  latency_ms: number;
}

export interface RunResult {
  passed: boolean;
  retries: number;
  /** True when this run called real models and was written to the fixture. */
  recorded: boolean;
  assertions: AssertionResult[];
  stats: RunStats;
  /** The trajectory, for reporters and `show` (not part of the normalized verdict). */
  trajectory?: Trajectory;
}

export interface Verdict {
  $schema?: string;
  id: string;
  file?: string;
  description?: string;
  tags: string[];
  status: Status;
  mode: Mode;
  passes: number;
  required: number;
  total: number;
  runs: RunResult[];
  error?: { code: string; message: string };
  /** Live connections strict replay refused (the case errors with `evals.replay_blocked`). Absent when none. */
  blocked?: number;
  reason?: string;
  /** The model this verdict qualifies (`run --model`, `models:`): one verdict per case and model. */
  model?: string;
  /** `run --repeat N`: the failure re-run N times, flaky or regressed. */
  flake?: Flake;
  duration_ms?: number;
}

export interface Report {
  $schema: string;
  tool: { package: string; version: string; language: "typescript" };
  mode: Mode;
  counts: Record<Status, number>;
  ok: boolean;
  /** Runs that called real models and were written to fixtures. */
  recorded: number;
  /** Live connections strict replay refused, summed over verdicts. "recorded 0" never hides a live call. */
  blocked: number;
  verdicts: Verdict[];
  /** The model matrix, one row per model in run order. */
  models?: ModelRow[];
  /** `run --repeat N`: failed cases classified. `ok` ignores flaky failures. */
  flakes?: { flaky: number; regressed: number };
  duration_ms: number;
}

/** What is known about a trajectory before its first event: the first line of a `*.trajectory.jsonl`. */
export interface TrajectoryHeader {
  $schema: string;
  id: string;
  started_at: string;
  input?: unknown;
}

/**
 * Live hooks for writers that stream a run as it happens (the results directory). Called synchronously and in
 * order: \`attemptStart\` when an attempt (1-based, the verdict's \`runs[attempt - 1]\`) begins, again with the same
 * number when a retry replaces it, then \`event\` for every captured event of that attempt. Observers must not throw.
 */
export interface RunObserver {
  attemptStart?(c: LoadedCase, attempt: number, header: TrajectoryHeader): void;
  event?(c: LoadedCase, attempt: number, event: Event): void;
  /**
   * After each evaluated run of a case that declares worlds: every world's initial state and its end state (the
   * initial state with the run's `world_change` events applied; `null` when they do not apply).
   */
  worlds?(c: LoadedCase, attempt: number, worlds: Readonly<Record<string, WorldStates>>): void;
}

/** A declared world's state before and after one run. */
export interface WorldStates {
  initial: unknown;
  final: unknown;
}

/** A world a case declares: the registered world and the seed for its instances. */
interface DeclaredWorld {
  world: AnyWorld;
  seed?: Record<string, unknown>;
}

/** `world:` of a case, resolved against the config and the packs. Throws `evals.world_not_found`. */
function declaredWorlds(c: Case, config: ResolvedConfig): Record<string, DeclaredWorld> {
  const out: Record<string, DeclaredWorld> = {};
  for (const [name, d] of Object.entries(c.world ?? {}).sort(([a], [b]) => compareCodePoints(a, b))) {
    out[name] =
      d.seed === undefined
        ? { world: resolveWorld(d.use ?? name, config) }
        : { world: resolveWorld(d.use ?? name, config), seed: d.seed };
  }
  return out;
}

/** The case's expectations plus the invariants its worlds ship (unioned, like suite invariants). */
function withWorldInvariants(
  expect: Expect | undefined,
  worlds: Readonly<Record<string, DeclaredWorld>>,
): Expect | undefined {
  const shipped = Object.values(worlds).flatMap((d) => d.world.invariants);
  if (shipped.length === 0) return expect;
  const own = Array.isArray(expect?.invariants) ? (expect.invariants as Invariant[]) : [];
  return { ...expect, invariants: unionInvariants(shipped, own) };
}

export interface RunOptions {
  mode?: Mode;
  /** Default: `loadConfig()`, the `viewport.config.*` in the working directory, as `viewport-evals run` reads it. */
  config?: ResolvedConfig;
  /** Treat as CI (strict replay). Default: `isCi()`: `CI`, or a CI system's own variable (`CI_VARS`). */
  ci?: boolean;
  concurrency?: number;
  store?: FixtureStore;
  /** Clock for trajectories (timestamps, wall-clock latency) and `recorded_at`. Default: the system clock. */
  clock?: Clock;
  /** Id generator for trajectories and events. */
  ids?: IdGenerator;
  signal?: AbortSignal;
  onCaseStart?: (c: LoadedCase) => void;
  onCaseDone?: (v: Verdict) => void;
  /** Streams attempts and events while cases run. */
  observer?: RunObserver;
  /**
   * `runCase`: the model this run qualifies. The agent gets it as `CaseInput.model`, `when` blocks match it, the
   * fixture is `<id>.<model>.fixture.json` and the verdict carries it.
   */
  model?: string;
  /** `runCases`: the model matrix (`run --model a,b`); default `config.models`. One verdict per case and model. */
  models?: readonly string[];
  /**
   * `runCases`: re-run each failed case this many times and classify it flaky (some re-run passed) or regressed (none
   * did). `ok` ignores flaky failures. Re-runs never write fixtures.
   */
  repeat?: number;
  /**
   * A simulated user (`converse`, `openevalsUser` in `@viewportai/evals`): after the case's own prompt or turns, it
   * writes each next turn from the conversation so far until it returns null or `maxTurns` turns ran. Not used by
   * `input.script` cases.
   */
  user?: UserTurn;
  /** Most user turns with `user`, the case's own included. Default 10. */
  maxTurns?: number;
  /**
   * `runCases`: reporters it drives the way `viewport-evals run` does: `onRunStart` before the first case,
   * `onCaseDone` per verdict, `onRunEnd` with the report, plus the live hooks (`onCaseStart`, `onAttemptStart`,
   * `onEvent`, `onWorlds`) on reporters that have them (`resultsReporter`).
   */
  reporters?: readonly Reporter[];
  /**
   * `runCases`: also write the results directory the viewer reads (`viewport-evals ui`): `true` for the config's
   * `resultsDir`, or a directory (relative to the working directory). Same layout as the CLI writes. Default off;
   * the CLI turns it on outside CI.
   */
  results?: boolean | string;
}

/**
 * Variables CI systems set that do not set `CI`: Jenkins, Azure Pipelines, AWS CodeBuild, TeamCity, Buildkite and
 * others that do but are worth naming. The Python twin lists the same names.
 */
export const CI_VARS: readonly string[] = [
  "JENKINS_URL",
  "BUILD_ID",
  "TF_BUILD",
  "CODEBUILD_BUILD_ID",
  "TEAMCITY_VERSION",
  "BUILDKITE",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "TRAVIS",
  "BITBUCKET_BUILD_NUMBER",
  "DRONE",
  "APPVEYOR",
  "SEMAPHORE",
  "BITRISE_IO",
  "CF_BUILD_ID",
  "HARNESS_BUILD_ID",
  "CONTINUOUS_INTEGRATION",
];

const truthy = (v: string | undefined): boolean => {
  const s = v?.trim().toLowerCase();
  return s !== undefined && s !== "" && s !== "false" && s !== "0";
};

/**
 * Whether this is a CI run. `CI` decides when it is set to something (in any case, surrounding spaces ignored):
 * `false` or `0` means not CI, even on a CI system, and anything else means CI. Otherwise any of `CI_VARS` set to
 * something other than `false` or `0` means CI. Pinned by spec/conformance/replay/ci.yaml.
 */
export const isCi = (env: Record<string, string | undefined> = process.env): boolean => {
  const ci = env.CI?.trim();
  if (ci !== undefined && ci !== "") return truthy(ci);
  return CI_VARS.some((name) => truthy(env[name]));
};

/** The mode when none is given: `VIEWPORT_EVALS_MODE`, else `replay` in CI, else `auto`. */
/** An imported run whose model calls were never recorded. */
const unrecordedImport = (f: Fixture): boolean =>
  f.runs.some((r) => r.source === "imported" && r.exchanges === undefined);

/** `on_miss: world`: the first world instance (by name) with a tool of that name. */
const worldHasTool =
  (worlds: Readonly<Record<string, WorldInstance<object>>>) =>
  (name: string): boolean =>
    Object.values(worlds).some((w) => w.tools.some((x) => x.name === name));

const toolMissMessage = (m: ToolMiss): string =>
  `${m.tool_name}(${canonicalJson(m.args ?? {})}) is not in the recording; set replay.on_miss to world or live to run it`;

export function defaultMode(env: Record<string, string | undefined> = process.env): Mode {
  const m = env.VIEWPORT_EVALS_MODE;
  if (m !== undefined && m !== "") {
    if (!(MODES as readonly string[]).includes(m))
      throw new ViewportEvalsError("evals.config_invalid", `VIEWPORT_EVALS_MODE must be one of ${MODES.join(", ")}`);
    return m as Mode;
  }
  return isCi(env) ? "replay" : "auto";
}

/** Runs that must pass: `min_passes`, else `ceil(pass_threshold * total)` (at least 1). */
export function requiredPasses(c: Pick<Case, "min_passes" | "pass_threshold">, total: number): number {
  if (c.min_passes !== undefined) return c.min_passes;
  return Math.max(1, Math.ceil((c.pass_threshold ?? 1) * total - 1e-9));
}

function stats(t: Trajectory, config: ResolvedConfig): RunStats {
  const cost = trajectoryCost(t, config.prices);
  return {
    tools: toolNames(t),
    model_calls: modelCalls(t).length,
    tokens: tokenTotals(t).tokens,
    cost_usd: cost.unpriced.length ? null : cost.usd,
    latency_ms: latencyMs(t),
  };
}

// ---------------------------------------------------------------- one agent run

function turnsOf(c: Case): { history: ChatMessage[]; turns: string[]; context: Record<string, unknown> } {
  if (typeof c.input === "string") return { history: [], turns: [c.input], context: {} };
  const history = [...(c.input.messages ?? [])];
  const turns = c.input.turns ? [...c.input.turns] : c.input.prompt !== undefined ? [c.input.prompt] : [];
  return { history, turns, context: c.input.context ?? {} };
}

const asText = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : stableJson(v));

const isTrajectory = (v: unknown): v is Trajectory =>
  isPlainObject(v) && Array.isArray(v.events) && v.$schema === TRAJECTORY_SCHEMA_URL;

class Timeout extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

/** Run the agent once across every turn of the case, capturing events. Never throws for agent errors. */
type Step = {
  user?: string | undefined;
  approval?: ApprovalStep;
  event?: Record<string, unknown>;
  advance?: string;
};

/** The case's episodes: `input.script`, or, for a case on a clock, its prompt or turns as user steps. */
function scriptOf(c: Case): Step[] | undefined {
  if (typeof c.input !== "string" && c.input.script?.length) return c.input.script.map((s: ScriptStep) => ({ ...s }));
  if (c.clock === undefined) return undefined;
  const { turns } = turnsOf(c);
  return turns.length ? turns.map((t) => ({ user: t })) : [{ user: undefined }];
}

function eventOf(step: Step): Record<string, unknown> {
  if (step.approval) return { type: "approval", ...step.approval };
  if (step.event) return { ...step.event };
  return { type: "user", content: step.user ?? "" };
}

type ApprovalStep = Extract<ScriptStep, { approval: unknown }>["approval"];

const caseClock = (c: Case): SimulatedClock | undefined =>
  c.clock === undefined
    ? undefined
    : new SimulatedClock(c.clock.start, c.clock.max_simulated ? { maxSimulated: c.clock.max_simulated } : {});

/** Cases on a clock patch the process's timers and Date, so they run one at a time. */
let clockChain: Promise<void> = Promise.resolve();
async function withClockLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = clockChain;
  let release = () => {};
  clockChain = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

const named = (name: string, message: string): Error => Object.assign(new Error(message), { name });

/** The adapters `runCases` resolved once for the whole run. `runCase` on its own resolves them from its config. */
const ADAPTERS = Symbol("viewportai.evals.adapters");
type WithAdapters = RunOptions & { [ADAPTERS]?: readonly string[] };

/** Install the framework adapters `config.instrument` names (`true`: auto, `false`: none, or slugs). */
const adaptersFor = (config: ResolvedConfig): Promise<string[]> => instrument(config.instrument);

/**
 * Run the agent once across every turn (or episode) of the case, capturing events. Never throws for agent errors. A
 * case with `clock` runs on its own simulated clock (`timeout_ms` stays on wall time).
 */
export async function runAgentOnce(
  c: Case,
  agent: Agent,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    clock?: Clock;
    ids?: IdGenerator;
    /** Called once, before the agent runs. */
    onStart?: (header: TrajectoryHeader) => void;
    /** Called with every event as the recorder keeps it (with its id). */
    onEvent?: (event: Event) => void;
    /** Worlds to give the agent: fresh instances for this call, shared by its turns. */
    worlds?: Readonly<Record<string, DeclaredWorld>>;
    /** Called with the fresh world instances before the agent runs (tool stubs resolve `on_miss: world` there). */
    onWorlds?: (worlds: Readonly<Record<string, WorldInstance<object>>>) => void;
    /** The model this run qualifies: `CaseInput.model` and the `viewport.evals.model` trajectory attribute. */
    model?: string;
    /** A simulated user writing the turns after the case's own (see `RunOptions.user`). */
    user?: UserTurn;
    maxTurns?: number;
    /**
     * Installed framework adapters (`instrument()`): every agent call enters their hooks in its own scope, so a case
     * agent on LangGraph, the OpenAI Agents SDK or the AI SDK is captured without wrapping itself in `trace()`.
     */
    adapters?: readonly string[];
  } = {},
): Promise<Trajectory> {
  const { history, turns, context } = turnsOf(c);
  const script = scriptOf(c);
  const sim = caseClock(c);
  const clock = sim ?? opts.clock;
  const worlds = Object.fromEntries(
    Object.entries(opts.worlds ?? {}).map(([name, d]) => [
      name,
      d.world.create(d.seed, { name }) as WorldInstance<object>,
    ]),
  );
  opts.onWorlds?.(worlds);
  const recorder = new TrajectoryRecorder({
    input: c.input,
    ...(clock ? { clock } : {}),
    ...(opts.ids ? { ids: opts.ids } : {}),
  });
  opts.onStart?.({
    $schema: TRAJECTORY_SCHEMA_URL,
    id: recorder.id,
    started_at: isoTimestamp(recorder.startedAt),
    input: c.input,
  });
  let turn = 0;
  const { onEvent } = opts;
  const adapters = opts.adapters ?? [];
  /** One agent call: captured into this run, inside the adapters' scope. */
  const callAgent = (input: CaseInput) => withSink(sink, () => withInstrumentation(adapters, () => agent(input)));
  const sink: Sink = {
    emit: (e: Event) => {
      let kept = e.turn === undefined ? { ...e, turn } : e;
      if (script && kept.episode_id === undefined) kept = { ...kept, episode_id: `ep_${turn}` };
      recorder.emit(kept);
      if (onEvent) onEvent(recorder.events[recorder.events.length - 1] as Event);
    },
  };
  const messages = [...history];
  const session: Record<string, unknown> = {};
  const ac = new AbortController();
  const onAbort = () => ac.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timerStop = new AbortController();
  let output: unknown;
  let error: ErrorInfo | undefined;

  /** Take one agent call's return: a trajectory's events and error, or its output. */
  const finishCall = (r: unknown) => {
    if (isTrajectory(r)) {
      // Agents built on a framework that returns a whole trajectory: adopt its events and outcome.
      for (const e of r.events) sink.emit(e);
      if (r.error) throw named(r.error.type, r.error.message);
      output = r.output;
    } else if (typeof r === "function") throw new TypeError(AGENT_RETURNED_FUNCTION);
    else output = r;
    messages.push({ role: "assistant", content: asText(output) });
  };

  const inputFor = (i: number, event: Record<string, unknown> | null): CaseInput => {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    return {
      prompt: lastUser?.content ?? "",
      history: [...messages],
      context,
      session,
      caseId: c.id,
      turn: i,
      signal: ac.signal,
      worlds,
      event,
      episode: i,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    };
  };

  const work = async () => {
    const steps: Array<string | undefined> = turns.length ? turns : opts.user ? [] : [undefined];
    const userState: Record<string, unknown> = {};
    const max = opts.maxTurns ?? DEFAULT_MAX_TURNS;
    for (let i = 0; ; i++) {
      let text: string | undefined;
      if (i < steps.length) text = steps[i];
      else if (opts.user && i < max) {
        // A simulated user writes the next turn (outside the agent's capture, inside record and replay).
        const last = [...messages].reverse().find((m) => m.role === "assistant");
        const produced = await nextMessage(opts.user, {
          messages: messages.map((m) => ({ ...m })),
          lastReply: last?.content ?? null,
          turn: i,
          caseId: c.id,
          worlds,
          session: userState,
        });
        if (produced === null) break;
        text = produced;
        turn = i;
        sink.emit(simulatedMessage(produced));
      } else break;
      turn = i;
      if (text !== undefined) messages.push({ role: "user", content: text });
      const r = await callAgent(inputFor(i, null));
      finishCall(r);
    }
  };

  /**
   * Run `input.script`: each step is an episode. User, approval and event steps call the agent once; an agent call
   * still waiting on simulated time when nothing else can run is suspended and resumes when a later `advance` wakes
   * its timer. `advance` moves the clock between a `suspend` and a `resume` event.
   */
  const episodes = async (steps: Step[]) => {
    type Finished = { ok: true; value: unknown } | { ok: false; error: unknown };
    const finished: Finished[] = [];
    const suspended: Array<{ i: number; done: () => boolean }> = [];
    const busy = sim ? toolBusySink(sim) : undefined;
    const quiet = async () => {
      // Nothing runs: no pending callback, nothing holding the clock, no new event for a few ms of real time.
      let stable = 0;
      let seen = -1;
      while (stable < 3) {
        await (sim ? sim.settle() : Promise.resolve());
        const n = recorder.events.length + finished.length;
        stable = n === seen && !sim?.busy ? stable + 1 : 0;
        seen = n;
        await wallSleep(2);
      }
    };
    const takeFinished = () => {
      while (finished.length) {
        const f = finished.shift() as Finished;
        if (!f.ok) throw f.error;
        finishCall(f.value);
      }
    };
    const call = async (input: CaseInput): Promise<unknown> => {
      const run = async () => await callAgent(input);
      if (!sim || !busy) return await run();
      // Spans read the scope's clock: a trace scope puts the simulated clock there (its events reach our sinks too).
      return (await coreTrace(() => withSink(busy, run), { clock: sim })).result;
    };
    for (const [i, step] of steps.entries()) {
      turn = i;
      if (step.advance !== undefined) {
        const s = sim as SimulatedClock; // validation: advance needs a clock
        const ms = parseDuration(step.advance);
        const target = s.now() + ms;
        if (target - s.start > s.maxSimulated) {
          throw new ViewportEvalsError(
            "evals.simulated_time_exceeded",
            `advance ${step.advance} would pass max_simulated (${formatDuration(s.maxSimulated)} after ${isoTimestamp(s.start)})`,
          );
        }
        const waitId = `advance-${i}`;
        sink.emit({
          type: "suspend",
          wait_id: waitId,
          wait_for: "timer",
          until: isoTimestamp(target),
          started_at: s.iso(),
        } as Event);
        await s.advance(ms, { settle: quiet });
        await quiet();
        takeFinished();
        sink.emit({ type: "resume", wait_id: waitId, waited_ms: ms, started_at: s.iso() } as Event);
        continue;
      }
      const event = eventOf(step);
      if (step.user !== undefined) messages.push({ role: "user", content: step.user });
      let done = false;
      const task = call(inputFor(i, event)).then(
        (value) => {
          done = true;
          finished.push({ ok: true, value });
        },
        (err: unknown) => {
          done = true;
          finished.push({ ok: false, error: err });
        },
      );
      if (!sim) await task;
      else {
        while (!done) {
          await quiet();
          if (!done && !sim.busy && sim.nextDue() !== undefined) {
            suspended.push({ i, done: () => done }); // waits on the clock: the next advance resumes it
            break;
          }
        }
        await quiet();
      }
      takeFinished();
    }
    if (sim) await quiet();
    takeFinished();
    const waiting = suspended.filter((s) => !s.done());
    if (waiting.length) {
      finished.length = 0;
      throw named(
        "EpisodeSuspended",
        `episode ${(waiting[0] as { i: number }).i} still waits on the clock when the script ends; add an advance step after it`,
      );
    }
  };

  const body = async () => {
    if (!script) return await work();
    if (!sim) return await episodes(script);
    return await withClockLock(() => runOnClock(sim, () => episodes(script), "timers", { auto: false }));
  };

  try {
    const ms = opts.timeoutMs;
    // In simulated runs the clock jumps (and patched timers follow it); timeout_ms is a real-time safety net.
    const deadline = (n: number) =>
      sim ? wallSleep(n, timerStop.signal) : (clock ?? systemClock).sleep(n, timerStop.signal);
    await (ms === undefined
      ? body()
      : Promise.race([
          body(),
          deadline(ms).then(
            () => {
              ac.abort(new Timeout(ms));
              throw new Timeout(ms);
            },
            () => new Promise<never>(() => {}), // stopped because the work finished first
          ),
        ]));
  } catch (err) {
    error = toErrorInfo(err);
  } finally {
    timerStop.abort();
    opts.signal?.removeEventListener("abort", onAbort);
  }
  const t = recorder.finish(error ? { output, error } : { output });
  const out: Trajectory = { ...t, events: dedupeEvents(t.events) };
  if (opts.model !== undefined) out.attributes = { ...(out.attributes ?? {}), [MODEL_ATTRIBUTE]: opts.model };
  return out;
}

/**
 * `<id>.fixture.json` for a run without a model; `<id>.<model>.fixture.json` in a model matrix (unsafe file name
 * characters become `-`), so each model records and replays its own traffic.
 */
export function modelFixturePath(path: string, model: string | undefined): string {
  if (model === undefined) return path;
  const safe = model.replace(/[^A-Za-z0-9._-]/g, "-");
  return path.endsWith(".fixture.json")
    ? `${path.slice(0, -".fixture.json".length)}.${safe}.fixture.json`
    : `${path}.${safe}`;
}

// ---------------------------------------------------------------- judges with the fixture's judgment cache

function cachedJudges(config: ResolvedConfig, judgments: Record<string, Judgment>, mayCall: boolean): Judge {
  return async (req: JudgeRequest) => {
    const key = judgmentKey(req.judge, req.rubric, req.threshold, req.value);
    const hit = judgments[key];
    if (hit) {
      const v: { passed: boolean; score?: number; reason?: string } = { passed: hit.passed };
      if (hit.score !== undefined) v.score = hit.score;
      if (hit.reason !== undefined) v.reason = hit.reason;
      return v;
    }
    if (!mayCall)
      throw new ViewportEvalsError("evals.judgment_missing", msg("verdict.judgment_missing", { judge: req.judge }));
    const judge = config.judges[req.judge];
    if (!judge) throw new ViewportError("core.judge_unavailable", `no judge named "${req.judge}" is configured`);
    // A judge call is the harness's own traffic: strict replay in a concurrent case must not block it.
    const v = await outsideReplay(() => judge(req));
    const j: Judgment = { judge: req.judge, passed: v.passed };
    if (v.score !== undefined) j.score = v.score;
    if (v.reason !== undefined) j.reason = v.reason;
    judgments[key] = j;
    return v;
  };
}

// ---------------------------------------------------------------- one case

const errorVerdict = (code: string, message: string) => ({ code, message });

/** Run one case in the given mode and return its verdict. Never throws for case-level problems. */
export async function runCase(lc: LoadedCase, opts: RunOptions): Promise<Verdict> {
  const started = performance.now();
  const c = lc.case;
  const config = opts.config ?? (await loadConfig());
  const ci = opts.ci ?? isCi();
  const mode = opts.mode ?? defaultMode();
  const store = opts.store ?? fileFixtureStoreAt(config.rootDir);
  const fixturePath = modelFixturePath(fixturePathFor(c, lc.file, config.fixturesDir), opts.model);
  const total = c.runs ?? 1;
  const required = requiredPasses(c, total);
  const base: Verdict = {
    id: c.id,
    file: lc.file,
    tags: c.tags ?? [],
    status: "pass",
    mode,
    passes: 0,
    required,
    total,
    runs: [],
  };
  if (c.description !== undefined) base.description = c.description;
  if (opts.model !== undefined) base.model = opts.model;
  // An error message can quote what the agent or a tool saw: it is masked like trajectories, in every mode.
  const done = (v: Partial<Verdict>): Verdict => ({
    ...base,
    ...v,
    ...(v.error ? { error: { ...v.error, message: maskSecrets(v.error.message) } } : {}),
    duration_ms: Math.round(performance.now() - started),
  });

  if (c.skip) return done({ status: "skip", required: 0, ...(typeof c.skip === "string" ? { reason: c.skip } : {}) });

  try {
    let fixture: Fixture | undefined;
    if (mode !== "live" && mode !== "record") fixture = await store.read(fixturePath);
    const stale = fixture ? staleness(c, fixture) : undefined;

    // Decide what to do.
    let effective: "rescore" | "replay" | "record" | "live";
    if (mode === "rescore") {
      if (!fixture)
        return done({
          status: "error",
          error: errorVerdict("evals.fixture_missing", msg("verdict.fixture_missing", { path: fixturePath })),
        });
      if (stale && ci)
        return done({
          status: "error",
          error: errorVerdict("evals.fixture_stale", msg("verdict.fixture_stale", { reason: stale })),
        });
      effective = "rescore";
    } else if (mode === "replay") {
      if (!fixture)
        return done({
          status: "error",
          error: errorVerdict("evals.fixture_missing", msg("verdict.fixture_missing", { path: fixturePath })),
        });
      if (stale && ci)
        return done({
          status: "error",
          error: errorVerdict("evals.fixture_stale", msg("verdict.fixture_stale", { reason: stale })),
        });
      effective = "replay";
    } else if (mode === "auto") {
      // An imported trace has tool results but no model traffic: its first local run records the model calls.
      effective = fixture && !stale && !unrecordedImport(fixture) ? "replay" : "record";
    } else effective = mode;

    // The baseline of run i: the imported trajectory it came from (tool stubs serve from it; expect.baseline diffs
    // against it). Record and live modes do not replay the fixture but still read it for that.
    const stubs = c.replay?.tools === "recorded";
    const prior =
      fixture ??
      (stubs || c.expect?.baseline !== undefined ? await store.read(fixturePath).catch(() => undefined) : undefined);
    const baselineOf = (i: number): Trajectory | undefined => importedOf(prior?.runs[i] ?? prior?.runs[0]);

    const judgments: Record<string, Judgment> = { ...(fixture?.judgments ?? {}) };
    // A judgment cache miss may call the judge in modes that run the agent and may record. Replay and rescore are
    // offline by contract and never call one. CI alone does not decide: a nightly `--mode live` job judges.
    const mayJudge = mode !== "replay" && mode !== "rescore";
    const worlds = declaredWorlds(c, config);
    const initials = Object.fromEntries(
      Object.entries(worlds).map(([name, d]) => [name, d.world.initialState(d.seed) as unknown]),
    );
    const declares = Object.keys(worlds).length > 0;
    const expect = withWorldInvariants(c.expect, worlds);
    const ctxFor = () => ({
      ...(declares ? { worlds: initials } : {}),
      prices: config.prices,
      judge: cachedJudges(config, judgments, mayJudge),
      plugins: config.assertions,
      case: c,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    });

    // What leaves the process (results files, reporters, exporters, fixtures) is masked in every mode, with the
    // fixtures' masks and `redactTrajectory` hook, and assertions read it, so every mode judges what it stores.
    const hook = config.replay.redactTrajectory;
    const asStored = (t: Trajectory): Trajectory => maskTrajectory(t, hook);
    const runs: RunResult[] = [];
    const recordedRuns: FixtureRun[] = [];
    let passes = 0;

    const evaluateRun = async (
      raw: Trajectory,
      retries: number,
      recorded: boolean,
      baseline?: Trajectory,
    ): Promise<RunResult | { error: { code: string; message: string } }> => {
      // Stored trajectories (older fixtures, imports) may hold the same call from two capture layers.
      const t: Trajectory = { ...raw, events: dedupeEvents(raw.events) };
      if (!t.error && !c.allow_empty && readsTrajectory(c.expect) && modelCalls(t).length === 0) {
        return { error: errorVerdict("evals.nothing_captured", msg("verdict.nothing_captured", { hint: "" })) };
      }
      const ctx = ctxFor();
      const assertions = [
        ...(await evaluate(expect, t, ctx)),
        ...(await assertBaseline(c.expect?.baseline, t, baseline, ctx)),
      ];
      if (declares && opts.observer?.worlds) {
        const states: Record<string, WorldStates> = {};
        for (const [name, initial] of Object.entries(initials)) {
          const end = rebuildState(initial, name, t);
          states[name] = { initial, final: end.ok ? end.state : null };
        }
        opts.observer.worlds(lc, runs.length + 1, states);
      }
      return {
        passed: assertions.every((a) => a.passed),
        retries,
        recorded,
        assertions,
        stats: stats(t, config),
        trajectory: t,
      };
    };

    if (effective === "rescore") {
      for (const r of (fixture as Fixture).runs.slice(0, Math.max(total, 1))) {
        const res = await evaluateRun(asStored(r.trajectory), 0, false, importedOf(r));
        if ("error" in res) return done({ status: "error", error: res.error, runs });
        runs.push(res);
        if (res.passed) passes++;
      }
    } else {
      const { agent } = resolveAgent(c.agent, config);
      const adapters = (opts as WithAdapters)[ADAPTERS] ?? (await adaptersFor(config));
      const expectsError = c.expect?.error !== undefined && c.expect.error !== false;
      const plan = effective === "replay" ? Math.min(total, (fixture as Fixture).runs.length) : total;
      for (let i = 0; i < plan; i++) {
        const recordedRun = effective === "replay" ? (fixture as Fixture).runs[i] : undefined;
        // A recorded run without exchanges (an imported trace) can only be rescored.
        if (recordedRun && recordedRun.exchanges === undefined) {
          const res = await evaluateRun(asStored(recordedRun.trajectory), 0, false, importedOf(recordedRun));
          if ("error" in res) return done({ status: "error", error: res.error, runs });
          runs.push(res);
          if (res.passed) passes++;
          continue;
        }
        let retries = 0;
        let t: Trajectory;
        let session: ReplaySession;
        const baseline = baselineOf(i);
        const attempt = runs.length + 1;
        const observer = opts.observer;
        let header: TrajectoryHeader | undefined;
        const observe = observer
          ? {
              onStart: (h: TrajectoryHeader) => {
                header = maskHeader(h, hook);
                observer.attemptStart?.(lc, attempt, header);
              },
              onEvent: (e: Event) => {
                const masked = maskEvent(e, header, hook);
                if (masked !== undefined) observer.event?.(lc, attempt, masked);
              },
            }
          : {};
        for (;;) {
          session = new ReplaySession({
            mode: effective === "replay" ? "replay" : effective === "record" ? "record" : "passthrough",
            exchanges: recordedRun?.exchanges ?? [],
            ...config.replay,
            allowHosts: [...(config.replay.allowHosts ?? []), ...(c.replay?.allow_hosts ?? [])],
          });
          const server = stubs
            ? new RecordedTools(baseline ?? { events: [] }, { onMiss: c.replay?.on_miss ?? "error" })
            : undefined;
          const run = () =>
            withReplay(session, () =>
              runAgentOnce(c, agent, {
                ...(c.timeout_ms !== undefined ? { timeoutMs: c.timeout_ms } : {}),
                ...(opts.signal ? { signal: opts.signal } : {}),
                ...(opts.clock ? { clock: opts.clock } : {}),
                ...(opts.ids ? { ids: opts.ids } : {}),
                ...(declares ? { worlds } : {}),
                ...(server ? { onWorlds: (w) => void (server.worldHas = worldHasTool(w)) } : {}),
                ...(opts.model !== undefined ? { model: opts.model } : {}),
                ...(opts.user ? { user: opts.user } : {}),
                ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
                adapters,
                ...observe,
              }),
            );
          // The case asked for replay, so core's "a tool server is answering" warning is acknowledged.
          t = await (server ? withToolServer(server.serve, run, { warn: false }) : run());
          if (session.blocked.length) {
            return done({
              status: "error",
              error: errorVerdict(
                "evals.replay_blocked",
                msg("verdict.replay_blocked", { targets: blockedTargets(session.blocked) }),
              ),
              blocked: session.blocked.length,
              runs,
            });
          }
          if (session.misses.length) {
            return done({
              status: "error",
              error: errorVerdict("evals.recording_miss", session.misses[0]?.message ?? "recording miss"),
              runs,
            });
          }
          const toolMiss = server?.misses.find((m) => m.handled === "error");
          if (toolMiss) {
            return done({
              status: "error",
              error: errorVerdict("evals.replay_tool_miss", toolMissMessage(toolMiss)),
              runs,
            });
          }
          if (t.error && !expectsError && retries < (c.retries ?? 0)) {
            retries++;
            continue;
          }
          break;
        }
        // A run is judged on what it stores, so a record run passes or fails exactly as its replay will.
        const stored = asStored(t);
        if (effective === "record")
          recordedRuns.push({
            ...(baseline ? { source: "imported" as const, baseline } : {}),
            exchanges: [...session.exchanges],
            trajectory: stored,
          });
        // `recorded` means real model traffic was captured (and billed), not merely that a fixture was written.
        const recorded = effective === "record" && session.exchanges.length > 0;
        const res = await evaluateRun(stored, retries, recorded, baseline);
        if (stored !== t && "passed" in res && !res.passed) warnMasked(c.id, maskedPaths(t, stored));
        if ("error" in res) return done({ status: "error", error: res.error, runs });
        runs.push(res);
        if (res.passed) passes++;
        const remaining = plan - runs.length;
        if (effective === "live" && (passes >= required || passes + remaining < required)) break;
      }
    }

    // Persist recordings (and newly cached judgments).
    const now = isoTimestamp((opts.clock ?? systemClock).now());
    if (effective === "record") {
      await store.write(fixturePath, newFixture(c, recordedRuns, now, judgments));
    } else if (fixture && Object.keys(judgments).length > Object.keys(fixture.judgments ?? {}).length) {
      await store.write(fixturePath, { ...fixture, judgments });
    }

    const passed = passes >= required;
    let status: Status = passed ? "pass" : "fail";
    if (c.xfail) status = passed ? "xpass" : "xfail";
    const v = done({ status, passes, runs });
    if (c.xfail && typeof c.xfail === "string") v.reason = c.xfail;
    return v;
  } catch (err) {
    const info =
      err instanceof ViewportError
        ? { code: err.code, message: err.message }
        : { code: "evals.run_failed", message: err instanceof Error ? err.message : String(err) };
    return done({ status: "error", error: info });
  }
}

// ---------------------------------------------------------------- many cases

async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Run cases with bounded concurrency and return the report. Verdicts keep load order (per case, one per model in a
 * model matrix). `reporters` get every hook, in order, as in `viewport-evals run`; `results: true` (or a directory)
 * writes the results directory the viewer reads.
 */
export async function runCases(cases: readonly LoadedCase[], opts: RunOptions = {}): Promise<Report> {
  const config = opts.config ?? (await loadConfig());
  const targets: Reporter[] = [...(opts.reporters ?? [])];
  const written = resultsOf(opts.results, config);
  if (written) targets.push(written);
  if (!targets.length) return runAll(cases, { ...opts, config });
  const reporter = combineReporters(targets);
  let pending: Promise<void> = Promise.resolve();
  const { onCaseStart, onCaseDone, observer } = opts;
  try {
    await reporter.onRunStart({ mode: opts.mode ?? defaultMode(), cases: cases.length, ci: opts.ci ?? isCi() });
    const report = await runAll(cases, {
      ...opts,
      config,
      onCaseStart: (lc) => {
        onCaseStart?.(lc);
        reporter.onCaseStart(lc);
      },
      observer: {
        attemptStart: (lc, n, header) => {
          observer?.attemptStart?.(lc, n, header);
          reporter.onAttemptStart(lc, n, header);
        },
        event: (lc, n, event) => {
          observer?.event?.(lc, n, event);
          reporter.onEvent(lc, n, event);
        },
        // The runner rebuilds world states only for an observer with a `worlds` hook.
        ...(observer?.worlds || targets.some((t) => t.onWorlds)
          ? {
              worlds: (lc: LoadedCase, n: number, states: Readonly<Record<string, WorldStates>>) => {
                observer?.worlds?.(lc, n, states);
                reporter.onWorlds(lc, n, states);
              },
            }
          : {}),
      },
      onCaseDone: (v) => {
        onCaseDone?.(v);
        // Async reporters finish in verdict order, before onRunEnd.
        pending = pending.then(() => reporter.onCaseDone(v));
      },
    });
    await pending;
    await reporter.onRunEnd(report);
    return report;
  } finally {
    // Marks unfinished work after an error; a no-op after a normal end.
    for (const t of targets) if (isResultsReporter(t)) t.writer.interrupt();
  }
}

function resultsOf(results: boolean | string | undefined, config: ResolvedConfig): ResultsReporter | undefined {
  if (results === undefined || results === false) return undefined;
  return resultsReporter({
    dir: results === true ? config.resultsDir : results,
    ...(config.path !== undefined ? { configPath: config.path } : {}),
  });
}

const isResultsReporter = (r: Reporter): r is ResultsReporter =>
  r.name === "results" && typeof (r as Partial<ResultsReporter>).writer?.interrupt === "function";

async function runAll(cases: readonly LoadedCase[], opts: RunOptions & { config: ResolvedConfig }): Promise<Report> {
  const started = performance.now();
  const mode = opts.mode ?? defaultMode();
  const models = [...(opts.models ?? opts.config.models ?? [])];
  const repeat = opts.repeat ?? 0;
  const jobs = cases.flatMap((lc) => (models.length ? models : [undefined]).map((model) => ({ lc, model })));
  const adapters = await adaptersFor(opts.config);
  const verdicts = await pool(jobs, opts.concurrency ?? opts.config.concurrency, async ({ lc, model }) => {
    opts.onCaseStart?.(lc);
    const { reporters: _reporters, results: _results, ...rest } = opts;
    const caseOpts: WithAdapters = { ...rest, mode, ...(model !== undefined ? { model } : {}), [ADAPTERS]: adapters };
    let v = await runCase(lc, caseOpts);
    if (repeat > 0 && v.status === "fail") v = { ...v, flake: await rerun(lc, caseOpts, repeat) };
    opts.onCaseDone?.(v);
    return v;
  });
  const counts: Record<Status, number> = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  let recorded = 0;
  let blocked = 0;
  for (const v of verdicts) {
    counts[v.status]++;
    recorded += v.runs.filter((r) => r.recorded).length;
    blocked += v.blocked ?? 0;
  }
  const flakes = flakeCounts(verdicts);
  const report: Report = {
    $schema: "https://getviewport.com/schemas/evals/report/v1.json",
    tool: {
      package: "@viewportai/evals",
      version: (await import("../generated/spec.js")).VERSION,
      language: "typescript",
    },
    mode,
    counts,
    // With --repeat, a failure that passed on a re-run is flaky and does not fail the report; a regressed one does.
    ok: counts.fail - flakes.flaky === 0 && counts.error === 0 && counts.xpass === 0,
    recorded,
    blocked,
    verdicts,
    duration_ms: Math.round(performance.now() - started),
  };
  if (models.length) report.models = modelSummary(verdicts, models);
  if (repeat > 0) report.flakes = flakes;
  return report;
}

/** Re-run a failed case `times` times, without observers or fixture writes, and classify the failure. */
async function rerun(lc: LoadedCase, opts: RunOptions, times: number): Promise<Flake> {
  const inner = opts.store ?? fileFixtureStore;
  const store: FixtureStore = { read: (path) => inner.read(path), write: async () => {} };
  const { observer: _observer, onCaseStart: _start, onCaseDone: _done, ...rest } = opts;
  let passes = 0;
  for (let i = 0; i < times; i++) if ((await runCase(lc, { ...rest, store })).status === "pass") passes++;
  return classifyFlake(passes, times);
}
