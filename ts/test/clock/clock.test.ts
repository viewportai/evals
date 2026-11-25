/** SimulatedClock: the shared vectors (spec/conformance/clock, also run by Python), holds and patching. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isoTimestamp, parseDuration, ViewportError } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { describe, expect, it } from "vitest";
import { SimulatedClock, simulatedClock } from "../../src/clock/index.js";

const DIR = join(import.meta.dirname, "..", "..", "..", "spec", "conformance", "clock");

interface SleepSpec {
  id: string;
  ms: number | string;
  then?: SleepSpec;
}
type Step = {
  sleep?: SleepSpec;
  cancel?: string;
  advance?: number | string;
  run_until?: string;
  idle?: boolean;
  mark?: string;
};
interface Vector {
  name: string;
  start?: string;
  max_simulated?: string;
  steps: Step[];
  expected: unknown;
}

const ms = (v: number | string): number => (typeof v === "string" ? parseDuration(v) : v);

async function runVector(v: Vector): Promise<unknown> {
  const clock = simulatedClock(v.start, { maxSimulated: v.max_simulated ?? "30d" });
  const wakes: Array<[string, string]> = [];
  const tasks = new Map<string, AbortController>();
  const start = (spec: SleepSpec): void => {
    const ac = new AbortController();
    tasks.set(spec.id, ac);
    void clock.sleep(ms(spec.ms), ac.signal).then(
      () => {
        wakes.push([spec.id, isoTimestamp(clock.now())]);
        if (spec.then) start(spec.then);
      },
      () => {},
    );
  };
  try {
    for (const step of v.steps) {
      if (step.sleep) start(step.sleep);
      else if (step.cancel) tasks.get(step.cancel)?.abort();
      else if (step.advance !== undefined) await clock.advance(step.advance);
      else if (step.run_until !== undefined) await clock.runUntil(step.run_until);
      else if (step.idle) await clock.idle();
      else if (step.mark) wakes.push([step.mark, isoTimestamp(clock.now())]);
    }
  } catch (err) {
    if (err instanceof ViewportError) return { wakes, error: err.code };
    throw err;
  } finally {
    for (const ac of tasks.values()) ac.abort();
  }
  return { wakes, now: isoTimestamp(clock.now()) };
}

describe("simulated clock vectors (spec/conformance/clock)", () => {
  for (const file of readdirSync(DIR)
    .filter((f) => f.endsWith(".yaml"))
    .sort()) {
    const doc = loadYaml(readFileSync(join(DIR, file), "utf8")).value as { vectors: Vector[] };
    for (const v of doc.vectors) it(`${file}#${v.name}`, async () => expect(await runVector(v)).toEqual(v.expected));
  }
});

describe("SimulatedClock", () => {
  it("holds still while real work runs", async () => {
    const clock = simulatedClock();
    const fired: number[] = [];
    void clock.sleep(1000).then(() => fired.push(clock.now()));
    const held = clock.hold(new Promise<string>((r) => setTimeout(() => r("done"), 20)));
    const idle = clock.idle();
    await new Promise((r) => setTimeout(r, 5));
    expect(fired).toEqual([]);
    expect(clock.busy).toBe(true);
    expect(await held).toBe("done");
    await idle;
    expect(fired).toEqual([clock.start + 1000]);
  });

  it("patches Date and, opt in, timers", async () => {
    const clock = simulatedClock("2026-11-25T09:00:00Z");
    const t0 = performance.now();
    const p = clock.patch({ timers: true });
    try {
      expect(new Date().toISOString()).toBe("2026-11-25T09:00:00.000Z");
      expect(Date.now()).toBe(clock.now());
      expect(new Date(0).getTime()).toBe(0);
      const woke = new Promise<string>((r) => setTimeout(() => r("woke"), 3 * 24 * 3600 * 1000));
      let ticks = 0;
      const interval = setInterval(() => ticks++, 3600 * 1000);
      const cancelled = setTimeout(() => {
        throw new Error("never");
      }, 10);
      clearTimeout(cancelled);
      await clock.advance("3d");
      clearInterval(interval);
      expect(await woke).toBe("woke");
      expect(ticks).toBe(72);
      expect(new Date().toISOString()).toBe("2026-11-28T09:00:00.000Z");
    } finally {
      p.restore();
    }
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(new Date().getUTCFullYear()).not.toBe(1970);
  });

  it("validates input and supports set and abort", async () => {
    const clock = new SimulatedClock(1000);
    clock.set("2026-01-02T00:00:00Z");
    expect(clock.iso()).toBe("2026-01-02T00:00:00.000Z");
    await expect(clock.advance(-1)).rejects.toThrow(/non-negative/);
    await expect(clock.sleep(-1)).rejects.toThrow(/non-negative/);
    const ac = new AbortController();
    ac.abort(new Error("stop"));
    await expect(clock.sleep(10, ac.signal)).rejects.toThrow("stop");
    expect(() => simulatedClock("not a date")).toThrow(RangeError);
    expect(clock.pending).toBe(0);
  });
});

describe("trace on a simulated clock", () => {
  it("auto-advances, stamps simulated time, keeps wall time, and patches Date", async () => {
    const { trace } = await import("../../src/index.js");
    const { emit } = await import("@viewportai/core");
    const clock = simulatedClock("2026-11-25T09:00:00Z");
    const t0 = performance.now();
    const t = await trace(
      async () => {
        emit({ type: "message", role: "user", content: "book it" });
        await clock.sleep(3 * 24 * 3600 * 1000); // a 3-day reminder
        emit({ type: "message", role: "assistant", content: `reminder at ${new Date().toISOString()}` });
        return "sent";
      },
      { clock, fixture: false, instrument: false, allowEmpty: true },
    );
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(t.output).toBe("sent");
    const traj = t.toTrajectory();
    expect(traj.attributes?.["viewport.evals.clock"]).toBe("simulated");
    expect(traj.started_at).toBe("2026-11-25T09:00:00.000Z");
    expect((traj.events[1] as { content: string }).content).toBe("reminder at 2026-11-28T09:00:00.000Z");
    expect(typeof traj.events[1]?.attributes?.["viewport.evals.wall_ms"]).toBe("number");
    expect(clock.iso()).toBe("2026-11-28T09:00:00.000Z");
  });

  it("stops a runaway interval with evals.simulated_time_exceeded", async () => {
    const { trace } = await import("../../src/index.js");
    const clock = simulatedClock(undefined, { maxSimulated: "1d" });
    await expect(
      trace(
        async () => {
          for (;;) await clock.sleep(3600 * 1000);
        },
        { clock, fixture: false, instrument: false, allowEmpty: true },
      ),
    ).rejects.toMatchObject({ code: "evals.simulated_time_exceeded" });
  });
});
