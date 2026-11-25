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
  compareCodePoints,
  type ErrorInfo,
  type Event,
  type IdGenerator,
  isoTimestamp,
  type Judge,
  type JudgeRequest,
  type Sink,
  stableJson,
  systemClock,
  TRAJECTORY_SCHEMA_URL,
  type Trajectory,
  TrajectoryRecorder,
  toErrorInfo,
  ViewportError,
  withSink,
} from "@viewportai/core";
import type { LoadedCase } from "../case/load.js";
import type { Case, ChatMessage, Expect } from "../case/types.js";
import { type Agent, type CaseInput, type ResolvedConfig, resolveAgent, resolveWorld } from "../config.js";
import { ViewportEvalsError } from "../errors.js";
import { type AssertionResult, evaluate, readsTrajectory } from "../expect/evaluate.js";
import {
  type Fixture,
  type FixtureRun,
  type FixtureStore,
  fileFixtureStore,
  fixturePathFor,
  type Judgment,
  judgmentKey,
  newFixture,
  staleness,
} from "../fixture.js";
import { unionInvariants } from "../invariants/load.js";
import type { Invariant } from "../invariants/types.js";
import { msg } from "../messages.js";
import { trajectoryCost } from "../pricing.js";
import { ReplaySession, withReplay } from "../replay/index.js";
import { dedupeEvents } from "../trace/dedupe.js";
import { latencyMs, modelCalls, tokenTotals, toolNames } from "../trajectory.js";
import { isPlainObject } from "../util.js";
import { rebuildState } from "../world/expect.js";
import type { AnyWorld, WorldInstance } from "../world/world.js";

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
  reason?: string;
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
  verdicts: Verdict[];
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
  config: ResolvedConfig;
  /** Treat as CI (strict replay). Default: `process.env.CI` is set and not "false". */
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
}

export const isCi = (env: Record<string, string | undefined> = process.env): boolean =>
  env.CI !== undefined && env.CI !== "" && env.CI !== "false" && env.CI !== "0";

/** The mode when none is given: `VIEWPORT_EVALS_MODE`, else `replay` in CI, else `auto`. */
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
  } = {},
): Promise<Trajectory> {
  const { history, turns, context } = turnsOf(c);
  const worlds = Object.fromEntries(
    Object.entries(opts.worlds ?? {}).map(([name, d]) => [
      name,
      d.world.create(d.seed, { name }) as WorldInstance<object>,
    ]),
  );
  const recorder = new TrajectoryRecorder({
    input: c.input,
    ...(opts.clock ? { clock: opts.clock } : {}),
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
  const sink: Sink = {
    emit: (e: Event) => {
      recorder.emit(e.turn === undefined ? { ...e, turn } : e);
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
  try {
    const work = (async () => {
      const steps = turns.length ? turns : [undefined];
      for (const [i, text] of steps.entries()) {
        turn = i;
        if (text !== undefined) messages.push({ role: "user", content: text });
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const input: CaseInput = {
          prompt: lastUser?.content ?? "",
          history: [...messages],
          context,
          session,
          caseId: c.id,
          turn: i,
          signal: ac.signal,
          worlds,
        };
        const r = await withSink(sink, () => agent(input));
        if (isTrajectory(r)) {
          // Agents built on a framework that returns a whole trajectory: adopt its events and outcome.
          for (const e of r.events) sink.emit(e);
          if (r.error) throw Object.assign(new Error(r.error.message), { name: r.error.type });
          output = r.output;
        } else output = r;
        messages.push({ role: "assistant", content: asText(output) });
      }
    })();
    const ms = opts.timeoutMs;
    await (ms === undefined
      ? work
      : Promise.race([
          work,
          (opts.clock ?? systemClock).sleep(ms, timerStop.signal).then(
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
  return { ...t, events: dedupeEvents(t.events) };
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
    const v = await judge(req);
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
  const config = opts.config;
  const ci = opts.ci ?? isCi();
  const mode = opts.mode ?? defaultMode();
  const store = opts.store ?? fileFixtureStore;
  const fixturePath = fixturePathFor(c, lc.file, config.fixturesDir);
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
  const done = (v: Partial<Verdict>): Verdict => ({
    ...base,
    ...v,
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
      effective = fixture && !stale ? "replay" : "record";
    } else effective = mode;

    const judgments: Record<string, Judgment> = { ...(fixture?.judgments ?? {}) };
    // A judgment cache miss may call the judge, except in CI and in strict replay: CI never pays for a model.
    const mayJudge = !ci && mode !== "replay";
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
    });

    const runs: RunResult[] = [];
    const recordedRuns: FixtureRun[] = [];
    let passes = 0;

    const evaluateRun = async (
      raw: Trajectory,
      retries: number,
      recorded: boolean,
    ): Promise<RunResult | { error: { code: string; message: string } }> => {
      // Stored trajectories (older fixtures, imports) may hold the same call from two capture layers.
      const t: Trajectory = { ...raw, events: dedupeEvents(raw.events) };
      if (!t.error && !c.allow_empty && readsTrajectory(c.expect) && modelCalls(t).length === 0) {
        return { error: errorVerdict("evals.nothing_captured", msg("verdict.nothing_captured", { hint: "" })) };
      }
      const assertions = await evaluate(expect, t, ctxFor());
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
        const res = await evaluateRun(r.trajectory, 0, false);
        if ("error" in res) return done({ status: "error", error: res.error, runs });
        runs.push(res);
        if (res.passed) passes++;
      }
    } else {
      const { agent } = resolveAgent(c.agent, config);
      const expectsError = c.expect?.error !== undefined && c.expect.error !== false;
      const plan = effective === "replay" ? Math.min(total, (fixture as Fixture).runs.length) : total;
      for (let i = 0; i < plan; i++) {
        const recordedRun = effective === "replay" ? (fixture as Fixture).runs[i] : undefined;
        // A recorded run without exchanges (an imported trace) can only be rescored.
        if (recordedRun && recordedRun.exchanges === undefined) {
          const res = await evaluateRun(recordedRun.trajectory, 0, false);
          if ("error" in res) return done({ status: "error", error: res.error, runs });
          runs.push(res);
          if (res.passed) passes++;
          continue;
        }
        let retries = 0;
        let t: Trajectory;
        let session: ReplaySession;
        const attempt = runs.length + 1;
        const observer = opts.observer;
        const observe = observer
          ? {
              onStart: (h: TrajectoryHeader) => observer.attemptStart?.(lc, attempt, h),
              onEvent: (e: Event) => observer.event?.(lc, attempt, e),
            }
          : {};
        for (;;) {
          session = new ReplaySession({
            mode: effective === "replay" ? "replay" : effective === "record" ? "record" : "passthrough",
            exchanges: recordedRun?.exchanges ?? [],
            ...config.replay,
          });
          t = await withReplay(session, () =>
            runAgentOnce(c, agent, {
              ...(c.timeout_ms !== undefined ? { timeoutMs: c.timeout_ms } : {}),
              ...(opts.signal ? { signal: opts.signal } : {}),
              ...(opts.clock ? { clock: opts.clock } : {}),
              ...(opts.ids ? { ids: opts.ids } : {}),
              ...(declares ? { worlds } : {}),
              ...observe,
            }),
          );
          if (session.misses.length) {
            return done({
              status: "error",
              error: errorVerdict("evals.recording_miss", session.misses[0]?.message ?? "recording miss"),
              runs,
            });
          }
          if (t.error && !expectsError && retries < (c.retries ?? 0)) {
            retries++;
            continue;
          }
          break;
        }
        if (effective === "record") recordedRuns.push({ exchanges: [...session.exchanges], trajectory: t });
        // `recorded` means real model traffic was captured (and billed), not merely that a fixture was written.
        const recorded = effective === "record" && session.exchanges.length > 0;
        const res = await evaluateRun(t, retries, recorded);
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

export async function runCases(cases: readonly LoadedCase[], opts: RunOptions): Promise<Report> {
  const started = performance.now();
  const mode = opts.mode ?? defaultMode();
  const verdicts = await pool(cases, opts.concurrency ?? opts.config.concurrency, async (lc) => {
    opts.onCaseStart?.(lc);
    const v = await runCase(lc, { ...opts, mode });
    opts.onCaseDone?.(v);
    return v;
  });
  const counts: Record<Status, number> = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  let recorded = 0;
  for (const v of verdicts) {
    counts[v.status]++;
    recorded += v.runs.filter((r) => r.recorded).length;
  }
  return {
    $schema: "https://getviewport.com/schemas/evals/report/v1.json",
    tool: {
      package: "@viewportai/evals",
      version: (await import("../generated/spec.js")).VERSION,
      language: "typescript",
    },
    mode,
    counts,
    ok: counts.fail === 0 && counts.error === 0 && counts.xpass === 0,
    recorded,
    verdicts,
    duration_ms: Math.round(performance.now() - started),
  };
}
