/**
 * `trace(fn)`: run agent code, capture everything it does, and get a `Trace` back.
 *
 * ```ts
 * const t = await trace(() => supportAgent.run("My order A-1001 arrived damaged."));
 * expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
 * ```
 *
 * Capture is ambient: adapters and core tools emit events into core's sink, and this scope collects them. Model
 * traffic is recorded to and replayed from the current test's fixture (DESIGN 6), so in-code tests run offline in
 * CI. Outside a test runner, or with `fixture: false`, nothing is recorded.
 */
import {
  type Clock,
  trace as coreTrace,
  type IdGenerator,
  isoTimestamp,
  type SinkLike,
  systemClock,
  type Trajectory,
  toErrorInfo,
  withSink,
} from "@viewportai/core";
import { type ClockPatch, isSimulatedClock, runOnClock, toolBusySink } from "../clock/index.js";
import type { ReplayOptions } from "../config.js";
import { FixtureError, ViewportEvalsError } from "../errors.js";
import type { AssertionPlugin, EvalContext } from "../expect/evaluate.js";
import { FIXTURE_SCHEMA_URL, type Fixture, type FixtureStore, fileFixtureStore } from "../fixture.js";
import { VERSION } from "../generated/spec.js";
import { msg } from "../messages.js";
import { toPosix } from "../paths.js";
import { type ModelPrice, mergePrices } from "../pricing.js";
import { blockedTargets, maskTrajectory, ReplaySession, withReplay } from "../replay/index.js";
import type { ReplayMode } from "../replay/types.js";
import { defaultMode, type Mode } from "../run/runner.js";
import { currentTraceFixture, nextRunIndex, slug } from "./context.js";
import { dedupeEvents } from "./dedupe.js";
import { type InstrumentOption, instrument, withInstrumentation } from "./instrument.js";
import { Trace } from "./view.js";

export interface TraceOptions {
  /** Also deliver every event to this sink. */
  sink?: SinkLike;
  /** Record and replay model traffic through this fixture file; `false` disables it. Default: the current test's. */
  fixture?: string | false;
  /** Default: `VIEWPORT_EVALS_MODE`, else `replay` in CI, else `auto`. */
  mode?: Mode;
  /** Adapters to install before running. Default `"auto"`. */
  instrument?: InstrumentOption;
  /** USD per million tokens, merged over the bundled table (for `usage.cost_usd` and `meets`). */
  pricing?: Record<string, ModelPrice>;
  /** Judge for `judge` matchers in `meets`. */
  judge?: EvalContext["judge"];
  /** Assertion plugins for `use:` in `meets` (the same shape as config `assertions`). */
  assertions?: Readonly<Record<string, AssertionPlugin>>;
  replay?: ReplayOptions;
  /** Allow `called()`, `upholds()` and `violations()` on a trace that captured nothing. */
  allowEmpty?: boolean;
  /** Timestamps and waits follow this clock. A `simulatedClock()` also auto-advances while `fn` waits on it. */
  clock?: Clock;
  /** With a simulated clock: `"wall"` (default) patches `Date`; `"timers"` also `setTimeout`/`setInterval`; `false` neither. */
  patch?: ClockPatch;
  ids?: IdGenerator;
  store?: FixtureStore;
}

const SESSION_MODE: Readonly<Record<Mode, ReplayMode | undefined>> = {
  replay: "replay",
  rescore: "replay",
  auto: "auto",
  record: "record",
  live: undefined,
};

/** An explicit `fixture` path as a target: POSIX (it keys the run counter and the store), its id from the file name. */
const fixtureTarget = (path: string) => ({
  path,
  id: slug(path.slice(path.lastIndexOf("/") + 1).replace(/\.fixture\.json$/, "") || "trace"),
});

/**
 * Run `fn`, capturing its events, and return a `Trace` whose `output` is `fn`'s return value. If `fn` throws, the
 * error propagates unchanged; recording still happens first.
 */
export async function trace<T>(fn: () => T | Promise<T>, options: TraceOptions = {}): Promise<Trace<Awaited<T>>> {
  const adapters = await instrument(options.instrument ?? "auto");
  const mode = options.mode ?? defaultMode();
  const store = options.store ?? fileFixtureStore;
  const target =
    options.fixture === false
      ? undefined
      : typeof options.fixture === "string"
        ? fixtureTarget(toPosix(options.fixture))
        : currentTraceFixture();
  const sessionMode = target ? SESSION_MODE[mode] : undefined;

  let fixture: Fixture | undefined;
  let index = 0;
  let session: ReplaySession | undefined;
  let missingFixture = false;
  if (target && sessionMode) {
    index = nextRunIndex(target.path);
    if (sessionMode !== "record") fixture = await store.read(target.path);
    const run = fixture?.runs[index];
    // A missing fixture only matters if the scope actually calls a model: code with scripted or fake models needs none.
    missingFixture = sessionMode === "replay" && run?.exchanges === undefined;
    session = new ReplaySession({ mode: sessionMode, exchanges: run?.exchanges ?? [], ...(options.replay ?? {}) });
  }

  let thrown: { error: unknown } | undefined;
  const simulated = isSimulatedClock(options.clock) ? options.clock : undefined;
  const wallStart = performance.now();
  const wall: number[] = [];
  const user = (): T | Promise<T> =>
    withInstrumentation(adapters, () => (options.sink ? withSink(options.sink, fn) : fn()));
  const body = async (): Promise<T | undefined> => {
    try {
      if (!simulated) return await user();
      const record = { emit: () => void wall.push(Math.round(performance.now() - wallStart)) };
      return await withSink(record, () =>
        withSink(toolBusySink(simulated), () => runOnClock(simulated, user, options.patch ?? "wall")),
      );
    } catch (error) {
      thrown = { error };
      return undefined;
    }
  };
  const traced = await coreTrace(() => (session ? withReplay(session, body) : body()), {
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.ids ? { ids: options.ids } : {}),
  });
  let events = traced.trajectory.events;
  if (simulated) {
    // Simulated runs keep the real elapsed time of every event next to its simulated timestamp.
    events = events.map((e, i) =>
      wall[i] === undefined
        ? e
        : ({ ...e, attributes: { ...(e.attributes ?? {}), "viewport.evals.wall_ms": wall[i] } } as typeof e),
    );
  }
  const trajectory: Trajectory = { ...traced.trajectory, events: dedupeEvents(events) };
  if (simulated) trajectory.attributes = { ...(trajectory.attributes ?? {}), "viewport.evals.clock": "simulated" };
  if (thrown) {
    delete trajectory.output;
    trajectory.error = toErrorInfo(thrown.error);
  }

  if (session?.blocked.length) {
    throw new ViewportEvalsError(
      "evals.replay_blocked",
      msg("verdict.replay_blocked", { targets: blockedTargets(session.blocked) }),
    );
  }
  if (missingFixture && session?.misses.length) {
    throw new FixtureError("evals.fixture_missing", msg("verdict.fixture_missing", { path: target?.path ?? "" }));
  }
  if (session?.misses.length) {
    throw new ViewportEvalsError(
      "evals.recording_miss",
      msg("verdict.recording_miss", { diff: session.misses[0]?.message ?? "" }),
    );
  }
  if (target && session && (session.mode === "record" || session.recordedCount > 0)) {
    const base: Fixture = fixture ?? (await store.read(target.path)) ?? { id: target.id, runs: [] };
    const runs = [...base.runs];
    runs[index] = {
      exchanges: [...session.exchanges],
      trajectory: maskTrajectory(trajectory, options.replay?.redactTrajectory),
    };
    const out: Fixture = {
      ...base,
      $schema: FIXTURE_SCHEMA_URL,
      id: target.id,
      recorded_at: isoTimestamp((options.clock ?? systemClock).now()),
      recorder: { package: "@viewportai/evals", version: VERSION, language: "typescript" },
      runs: runs.map((r) => r ?? { trajectory: { events: [] } }),
    };
    await store.write(target.path, out);
  }

  if (thrown) throw thrown.error;
  return new Trace<Awaited<T>>(
    trajectory,
    {
      prices: mergePrices(options.pricing),
      ...(options.judge ? { judge: options.judge } : {}),
      ...(options.assertions ? { assertions: options.assertions } : {}),
      ...(options.allowEmpty ? { allowEmpty: true } : {}),
    },
    traced.result as Awaited<T>,
  );
}
