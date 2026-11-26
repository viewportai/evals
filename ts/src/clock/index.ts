/**
 * Simulated time (DESIGN 20.4, 20.10). `simulatedClock()` is a core `Clock` whose time only moves when you move it,
 * or when nothing else can make progress:
 *
 * ```ts
 * const clock = simulatedClock("2026-11-25T09:00:00Z");
 * const reminder = sendReminderIn(clock, "3d");
 * await clock.advance("3d");   // wakes every timer due on the way, one due time at a time
 * await clock.idle();          // or: jump to each next timer until nothing waits on the clock
 * ```
 *
 * Unlike core's `FakeClock` (which jumps straight to the target), a simulated clock wakes one due time at a time and
 * lets pending work run between wakes (sinon's `tickAsync`), so a timer set by a woken task inside the window fires
 * too. Simultaneous timers wake in the order they were set. Semantics are pinned by spec/conformance/clock, which
 * Python runs too.
 *
 * Safe auto-advance: time only jumps when nothing is busy (`clock.hold(promise)`, replay and live transports, core
 * tool calls). `maxSimulated` (default 30 days from the start) stops a runaway interval with
 * `evals.simulated_time_exceeded`.
 *
 * Patching (`clock.patch({ timers })`): `Date.now` and `new Date()` follow the clock; with `timers: true`,
 * `setTimeout` and `setInterval` too (process-global while patched; refused when vitest fake timers are active).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type Clock, isoTimestamp, parseDuration } from "@viewportai/core";
import { ViewportEvalsError } from "../errors.js";

/** 2026-01-01T00:00:00.000Z, core's `FakeClock` epoch. */
export const DEFAULT_START = Date.UTC(2026, 0, 1);
const DEFAULT_MAX_SIMULATED = "30d";

interface Sleeper {
  due: number;
  seq: number;
  resolve: () => void;
  done: boolean;
}

const toMs = (at: number | string | Date): number => {
  if (typeof at === "number") return at;
  const ms = (at instanceof Date ? at : new Date(at)).getTime();
  if (Number.isNaN(ms)) throw new RangeError(`not an instant: ${String(at)}`);
  return ms;
};

const duration = (by: number | string): number => {
  const ms = typeof by === "string" ? parseDuration(by) : by;
  if (!(ms >= 0)) throw new RangeError(`advance needs a non-negative duration, got ${String(by)}`);
  return ms;
};

/** Let every pending promise chain run: a few macrotask boundaries drain the microtask queue in between. */
const realImmediate = globalThis.setImmediate;
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => realImmediate(r));
}

export interface SimulatedClockOptions {
  /** Default `30d` after the start. */
  maxSimulated?: number | string;
}

export interface PatchOptions {
  /** Also run `setTimeout` / `setInterval` on simulated time. Default false. */
  timers?: boolean;
  /** `Date.now` and `new Date()`. Default true. */
  wall?: boolean;
}

/** A core Clock on simulated time. Build with `simulatedClock()`. */
export class SimulatedClock implements Clock {
  readonly start: number;
  readonly maxSimulated: number;
  private ms: number;
  private seq = 0;
  private sleepers: Sleeper[] = [];
  private busyCount = 0;
  private driving = 0;

  constructor(start?: number | string | Date, options: SimulatedClockOptions = {}) {
    this.ms = start === undefined ? DEFAULT_START : toMs(start);
    this.start = this.ms;
    this.maxSimulated = duration(options.maxSimulated ?? DEFAULT_MAX_SIMULATED);
  }

  now(): number {
    return this.ms;
  }

  iso(): string {
    return isoTimestamp(this.ms);
  }

  /** Resolve after `ms` milliseconds of simulated time; rejects with `signal.reason` when the signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (!(ms >= 0))
      return Promise.reject(new RangeError(`sleep needs a non-negative number of milliseconds, got ${String(ms)}`));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (ms === 0) return new Promise((r) => realImmediate(r));
    return new Promise<void>((resolve, reject) => {
      const s: Sleeper = { due: this.ms + ms, seq: this.seq++, resolve, done: false };
      this.sleepers.push(s);
      signal?.addEventListener(
        "abort",
        () => {
          if (s.done) return;
          s.done = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }

  /** Timers waiting on this clock. */
  get pending(): number {
    return this.sleepers.filter((s) => !s.done).length;
  }

  /** True while real work holds the clock still. */
  get busy(): boolean {
    return this.busyCount > 0;
  }

  /** Mark real work in progress until the returned function is called; auto-advance waits meanwhile. */
  enterBusy(): () => void {
    this.busyCount++;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        this.busyCount--;
      }
    };
  }

  /** Await `work` while holding the clock still (for work the clock cannot see, such as real I/O). */
  async hold<T>(work: Promise<T> | (() => Promise<T>)): Promise<T> {
    this.busyCount++;
    try {
      return await (typeof work === "function" ? work() : work);
    } finally {
      this.busyCount--;
    }
  }

  /** When the next timer on this clock is due, in epoch milliseconds; undefined when nothing waits. */
  nextDue(): number | undefined {
    this.sleepers = this.sleepers.filter((s) => !s.done);
    let due: number | undefined;
    for (const s of this.sleepers) if (due === undefined || s.due < due) due = s.due;
    return due;
  }

  /** Move to `due` and wake every timer due by then, in due order, then set order. */
  private wake(due: number): void {
    this.ms = Math.max(this.ms, due);
    const now = this.sleepers.filter((s) => !s.done && s.due <= this.ms).sort((a, b) => a.due - b.due || a.seq - b.seq);
    for (const s of now) {
      s.done = true;
      s.resolve();
    }
  }

  /**
   * Move time forward by `by` (`"2d"` or milliseconds), waking each due time in order and letting work run between
   * wakes. A timer set inside the window by a woken task fires too, if it is due in the window. `settle`, when given,
   * is awaited after each wake too (to wait for work the clock cannot see).
   */
  async advance(by: number | string, options: { settle?: () => Promise<void> } = {}): Promise<void> {
    await this.runTo(this.ms + duration(by), options.settle);
  }

  /** Let every pending promise chain run until nothing is left to do right now. */
  async settle(): Promise<void> {
    await settle();
  }

  /** `advance` to an instant (ISO 8601, epoch milliseconds or a Date). An instant in the past does nothing. */
  async runUntil(at: number | string | Date): Promise<void> {
    const target = toMs(at);
    if (target > this.ms) await this.runTo(target);
  }

  private async runTo(target: number, between?: () => Promise<void>): Promise<void> {
    // Time is driven explicitly here: auto-advance (runOnClock) must not wake timers meanwhile, or a timer it woke
    // could still be waiting to run when this moves past it.
    this.driving++;
    try {
      await this.runToTarget(target, between);
    } finally {
      this.driving--;
    }
  }

  private async runToTarget(target: number, between?: () => Promise<void>): Promise<void> {
    await settle();
    for (;;) {
      const due = this.nextDue();
      if (due === undefined || due > target) break;
      this.wake(due);
      await settle();
      if (between) await between();
    }
    this.ms = Math.max(this.ms, target);
    await settle();
  }

  /**
   * Auto-advance: whenever nothing is busy, jump to the next timer, until nothing waits on the clock. Throws
   * `evals.simulated_time_exceeded` past `maxSimulated`.
   */
  async idle(): Promise<void> {
    for (;;) {
      await settle();
      if (this.busyCount > 0 || this.driving > 0) {
        // Real work in flight, or advance() / runUntil() moving time: wait on real time.
        await new Promise<void>((r) => realSetTimeout(r, 1));
        continue;
      }
      const due = this.nextDue();
      if (due === undefined) return;
      if (due - this.start > this.maxSimulated) {
        throw new ViewportEvalsError(
          "evals.simulated_time_exceeded",
          `simulated time would pass maxSimulated (${this.maxSimulated} ms after ${isoTimestamp(this.start)}); a timer keeps re-arming. Raise maxSimulated or stop the interval`,
        );
      }
      this.wake(due);
    }
  }

  /** Jump without waking anything (setup before timers exist). Use `advance` / `runUntil` to wake. */
  set(at: number | string | Date): void {
    this.ms = toMs(at);
  }

  /**
   * Make code that does not take a Clock follow simulated time until `restore()`: `Date.now` and `new Date()`, and
   * with `timers: true` also `setTimeout` / `setInterval` (process-global; refused under vitest fake timers).
   */
  patch(options: PatchOptions = {}): { restore(): void } {
    const restores: Array<() => void> = [];
    if (options.wall ?? true) restores.push(patchDate(this));
    if (options.timers) restores.push(patchTimers(this));
    return {
      restore() {
        for (const r of restores.reverse()) r();
      },
    };
  }
}

const realSetTimeout = globalThis.setTimeout;

function fakeTimersActive(): boolean {
  const g = globalThis as unknown as { setTimeout: { clock?: unknown }; Date: { isFake?: boolean } };
  return g.setTimeout.clock !== undefined || g.Date.isFake === true;
}

function patchDate(clock: SimulatedClock): () => void {
  if (fakeTimersActive())
    throw new ViewportEvalsError(
      "evals.clock_unsupported",
      "vitest fake timers are active: use vi.useRealTimers() with a simulated clock",
    );
  const Real = globalThis.Date;
  class SimulatedDate extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(clock.now());
      else super(...(args as [number]));
    }
    static override now(): number {
      return clock.now();
    }
  }
  globalThis.Date = SimulatedDate as DateConstructor;
  return () => {
    globalThis.Date = Real;
  };
}

function patchTimers(clock: SimulatedClock): () => void {
  if (fakeTimersActive())
    throw new ViewportEvalsError(
      "evals.clock_unsupported",
      "vitest fake timers are active: use vi.useRealTimers() with a simulated clock",
    );
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = {
    setTimeout: g.setTimeout,
    clearTimeout: g.clearTimeout,
    setInterval: g.setInterval,
    clearInterval: g.clearInterval,
  };
  const live = new Map<number, AbortController>();
  let next = 1;
  const start = (fn: (...a: unknown[]) => void, ms: number, args: unknown[], repeat: boolean): number => {
    const id = next++;
    const ac = new AbortController();
    live.set(id, ac);
    const loop = async () => {
      do {
        try {
          await clock.sleep(Math.max(0, Number(ms) || 0) || (repeat ? 1 : 0), ac.signal);
        } catch {
          return;
        }
        fn(...args);
      } while (repeat && !ac.signal.aborted);
      live.delete(id);
    };
    void loop();
    return id;
  };
  const clear = (id: unknown) => {
    live.get(Number(id))?.abort();
    live.delete(Number(id));
  };
  g.setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => start(fn, ms, args, false);
  g.setInterval = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => start(fn, ms, args, true);
  g.clearTimeout = clear;
  g.clearInterval = clear;
  return () => {
    for (const ac of live.values()) ac.abort();
    Object.assign(g, saved);
  };
}

/** A Clock on simulated time, starting at `start` (ISO 8601, epoch milliseconds or a Date; default 2026-01-01). */
export const simulatedClock = (start?: number | string | Date, options: SimulatedClockOptions = {}): SimulatedClock =>
  new SimulatedClock(start, options);

// ---------------------------------------------------------------- running code on a simulated clock

const scope = new AsyncLocalStorage<SimulatedClock>();

/** The simulated clock the current `trace()` runs on, if any. */
export const currentSimulatedClock = (): SimulatedClock | undefined => scope.getStore();

/** Hold the current simulated clock still while `work` runs (real I/O). A pass-through outside a simulated scope. */
export function holdIfSimulated<T>(work: Promise<T>): Promise<T> {
  const clock = scope.getStore();
  return clock ? clock.hold(work) : work;
}

export const isSimulatedClock = (c: unknown): c is SimulatedClock => c instanceof SimulatedClock;

/** What `trace(fn, { clock, patch })` patches: `"wall"` (default: `Date`), `"timers"` (also timers), or `false`. */
export type ClockPatch = "wall" | "timers" | false;

/**
 * Run `fn` on `clock` with auto-advance: whenever nothing is busy and `fn` waits on the clock, time jumps to the next
 * due timer. Code inside sees simulated time through the patches chosen. Throws `evals.simulated_time_exceeded` when a
 * runaway timer passes `maxSimulated`.
 */
export async function runOnClock<T>(
  clock: SimulatedClock,
  fn: () => T | Promise<T>,
  patch: ClockPatch = "wall",
  options: { auto?: boolean } = {},
): Promise<T> {
  const patched = patch === false ? undefined : clock.patch({ timers: patch === "timers" });
  try {
    // auto: false: the clock is in scope and patched, but time moves only through advance / runUntil (script cases).
    if (options.auto === false) return await scope.run(clock, async () => await fn());
    return await scope.run(clock, async () => {
      let settled = false;
      const work = Promise.resolve()
        .then(fn)
        .finally(() => {
          settled = true;
        });
      const quiet = work.then(
        () => undefined,
        () => undefined,
      );
      while (!settled) {
        await clock.idle();
        if (!settled) await Promise.race([quiet, new Promise<void>((r) => realSetTimeout(r, 1))]);
      }
      return work;
    });
  } finally {
    patched?.restore();
  }
}

/**
 * Sleep `ms` milliseconds of real time, whatever the patched timers say. A deadline in a simulated run uses this.
 * Rejects with `signal.reason` when the signal aborts.
 */
export function wallSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const t = realSetTimeout(() => resolve(), ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearRealTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
const clearRealTimeout = globalThis.clearTimeout;

/** A sink that holds the clock still while a core tool call runs (span start to span end). */
export function toolBusySink(clock: SimulatedClock): {
  start(e: { type: string; id?: string }): void;
  emit(e: { type: string; id?: string }): void;
} {
  const open = new Map<string, () => void>();
  return {
    start(e) {
      if (e.type === "tool_call" && e.id !== undefined) open.set(e.id, clock.enterBusy());
    },
    emit(e) {
      if (e.type === "tool_call" && e.id !== undefined) {
        open.get(e.id)?.();
        open.delete(e.id);
      }
    },
  };
}
