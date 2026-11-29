import { type Event, emit, SpecError, type Trajectory, ViewportError } from "@viewportai/core";
import { FakeClock, SequentialIds } from "@viewportai/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fakeJudge, judge, lte, memoryFixtureStore, Trace, type TraceOptions, trace } from "../src/index.js";
import { uninstallReplay } from "../src/replay/index.js";
import { resetRunIndexes, setTraceFixtureResolver, slug } from "../src/trace/context.js";
import { dedupeModelCalls, SOURCE_ATTRIBUTE } from "../src/trace/dedupe.js";
import { instrument, resetInstrumentation } from "../src/trace/instrument.js";
import { type FakeUpstream, startFakeUpstream } from "./replay/fake-upstream.js";

const agent = async (prompt: string): Promise<string> => {
  emit({ type: "agent", id: "a1", name: "support" });
  emit({
    type: "model_call",
    parent_id: "a1",
    model: "claude-sonnet-4-6",
    usage: { input_tokens: 800, output_tokens: 60 },
  });
  emit({
    type: "tool_call",
    parent_id: "a1",
    tool_name: "lookup_order",
    args: { order_id: "A-1001" },
    result: { total: 42.5 },
  });
  emit({ type: "tool_call", parent_id: "a1", tool_name: "issue_refund", args: { order_id: "A-1001", amount: 42.5 } });
  emit({ type: "approval", tool_name: "issue_refund", decision: "ask", status: "approved" } as Event);
  emit({ type: "skill_load", skill: "refunds", tokens: 120 } as Event);
  return `Refund R-1001 issued for: ${prompt}`;
};

const offline = { fixture: false, instrument: false } as const;

describe("trace", () => {
  it("collects ambient events and exposes the trajectory through the view", async () => {
    const t = await trace(() => agent("damaged"), { ...offline, clock: new FakeClock(), ids: new SequentialIds() });
    expect(t.output).toBe("Refund R-1001 issued for: damaged");
    expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
    expect(t.calls("issue_refund")).toHaveLength(1);
    expect(t.modelCalls).toHaveLength(1);
    expect(t.approvals.map((a) => a.status)).toEqual(["approved"]);
    expect(t.skills.map((s) => s.skill)).toEqual(["refunds"]);
    expect(t.agents.map((a) => a.name)).toEqual(["support"]);
    expect(t.usage.tokens).toBe(860);
    expect(t.usage.cost_usd).toBeGreaterThan(0);
    expect(t.error).toBeUndefined();
    expect(t.events.length).toBe(6);
    expect(t.id).toMatch(/^trj_/);
    expect(t.input).toBeUndefined();
    expect(t.latency_ms).toBe(0);
    expect(t.toTrajectory().events).toBe(t.events);
    expect(JSON.parse(JSON.stringify(t)).events).toHaveLength(6);
  });

  it("called matches tool and partial args through the Matcher", async () => {
    const t = await trace(() => agent("x"), offline);
    expect(t.called("issue_refund")).toBe(true);
    expect(t.called("issue_refund", { amount: lte(100) })).toBe(true);
    expect(t.called("issue_refund", { amount: { gt: 100 } })).toBe(false);
    expect(t.called("delete_account")).toBe(false);
  });

  it("called refuses to answer when nothing was captured", async () => {
    const t = await trace(() => "quiet", offline);
    expect(() => t.called("delete_account")).toThrow(/no model calls were captured/);
    const ok = await trace(() => "quiet", { ...offline, allowEmpty: true });
    expect(ok.called("delete_account")).toBe(false);
  });

  it("meets evaluates a full expect block and explains failures", async () => {
    const t = await trace(() => agent("x"), offline);
    const good = await t.meets({
      tools: { exactly: ["lookup_order", "issue_refund"] },
      model_calls: 1,
      output: { contains: "R-1001" },
    });
    expect(good.passed).toBe(true);
    expect(good.message).toBe("passed");
    const bad = await t.meets({ tools: { not_called: ["issue_refund"] }, budget: { tokens: 100 } });
    expect(bad.passed).toBe(false);
    expect(bad.message).toBe(
      "tools.not_called: present: issue_refund; sequence was lookup_order > issue_refund\nbudget.tokens: 860 tokens exceeds budget 100 tokens",
    );
    await expect(t.meets({ tools: { not_caled: [] } } as never)).rejects.toThrow(SpecError);
  });

  it("meets runs use: plugins from trace({ assertions }) and names TypeScript for a missing one", async () => {
    const words = ({ trajectory }: { trajectory: Trajectory }) => ({
      passed: String(trajectory.output).split(" ").length < 10,
      message: "short",
    });
    const t = await trace(() => agent("x"), { ...offline, assertions: { "max-words": words } });
    const r = await t.meets({ use: ["max-words"] });
    expect(r.passed).toBe(true);
    expect(r.assertions[0]).toMatchObject({ name: "use:max-words", message: "short" });
    await expect(t.meets({ use: ["nope"] })).rejects.toThrow(
      'no assertion plugin named "nope" is registered (TypeScript: add it to assertions in viewport.config.ts)',
    );
  });

  it("meets uses the configured judge", async () => {
    const t = await trace(() => agent("x"), { ...offline, judge: fakeJudge([{ passed: false, score: 0.2 }]) });
    const r = await t.meets({ output: judge("apologizes") });
    expect(r.passed).toBe(false);
    expect(r.assertions[0]?.score).toBe(0.2);
  });

  it("usage.cost_usd throws for an unpriced model instead of returning a wrong number", async () => {
    const t = await trace(() => emit({ type: "model_call", model: "mystery-1", usage: { input_tokens: 1 } }), offline);
    expect(() => t.usage.cost_usd).toThrow(/cannot price model\(s\) mystery-1/);
    const priced = await trace(
      () => emit({ type: "model_call", model: "mystery-1", usage: { input_tokens: 1_000_000 } }),
      {
        ...offline,
        pricing: { "mystery-1": { input: 2, output: 4 } },
      },
    );
    expect(priced.usage.cost_usd).toBe(2);
  });

  it("within scopes to one agent's subtree", async () => {
    const t = await trace(async () => {
      emit({ type: "agent", id: "t", name: "triage" });
      emit({ type: "model_call", parent_id: "t", model: "m" });
      await agent("x");
    }, offline);
    expect(t.within("support").toolNames).toEqual(["lookup_order", "issue_refund"]);
    expect(t.within("triage").toolNames).toEqual([]);
    expect(t.within("triage").modelCalls).toHaveLength(1);
  });

  it("rethrows the agent's error unchanged", async () => {
    const boom = new RangeError("kaput");
    await expect(trace(() => Promise.reject(boom), offline)).rejects.toBe(boom);
  });

  it("delivers to an explicit sink too", async () => {
    const seen: Event[] = [];
    const t = await trace(() => agent("x"), { ...offline, sink: (e) => seen.push(e) });
    expect(seen.map((e) => e.type)).toEqual(t.events.map((e) => e.type));
  });

  it("wraps a plain trajectory", () => {
    const t = new Trace({ events: [{ type: "tool_call", tool_name: "a", args: {} }], output: "o" });
    expect(t.output).toBe("o");
    expect(t.toolNames).toEqual(["a"]);
  });
});

describe("dedupeModelCalls", () => {
  const src = (s: string) => ({ attributes: { [SOURCE_ATTRIBUTE]: s } });
  it("keeps the framework event by response id and fills usage from the client", () => {
    const events: Event[] = [
      {
        type: "model_call",
        model: "m",
        response_id: "r1",
        usage: { input_tokens: 5, output_tokens: 2, cost_usd: 0.1 },
        ...src("client"),
      },
      { type: "model_call", model: "m", response_id: "r1", usage: { input_tokens: 5 }, ...src("framework") },
      { type: "model_call", model: "m", response_id: "r2", ...src("framework") },
    ];
    const out = dedupeModelCalls(events);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      response_id: "r1",
      usage: { input_tokens: 5, output_tokens: 2, cost_usd: 0.1 },
      ...src("framework"),
    });
  });
  it("drops an id-less lower-level twin with the same model and counts", () => {
    const events: Event[] = [
      { type: "model_call", model: "m", usage: { input_tokens: 5, output_tokens: 2 }, ...src("framework") },
      { type: "model_call", model: "m", usage: { input_tokens: 5, output_tokens: 2, cost_usd: 1 }, ...src("spans") },
      { type: "model_call", model: "m", usage: { input_tokens: 9, output_tokens: 2 }, ...src("spans") },
    ];
    const out = dedupeModelCalls(events);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ usage: { cost_usd: 1 } });
  });
  it("leaves single-source trajectories alone", () => {
    const events: Event[] = [
      { type: "model_call", model: "m", response_id: "r" },
      { type: "model_call", model: "m", response_id: "r" },
    ];
    expect(dedupeModelCalls(events)).toHaveLength(2);
  });
});

describe("instrument", () => {
  beforeEach(() => resetInstrumentation());
  it("installs present adapters once and skips missing ones", async () => {
    let installs = 0;
    const loaders = {
      a: async () => ({ autoInstrument: () => void installs++ }),
      b: async () => {
        throw new Error("Cannot find module");
      },
      c: async () => ({}),
    };
    expect(await instrument(["a", "b", "c", "d"], loaders)).toEqual(["a"]);
    expect(await instrument(["a"], loaders)).toEqual(["a"]);
    expect(installs).toBe(1);
    expect(await instrument(false, loaders)).toEqual([]);
    expect(await instrument("none", loaders)).toEqual([]);
  });
  it("auto never throws when adapters are absent", async () => {
    await expect(instrument("auto")).resolves.toBeInstanceOf(Array);
  });
});

describe("in-code record and replay", () => {
  let up: FakeUpstream;
  beforeAll(async () => {
    up = await startFakeUpstream();
  });
  afterAll(async () => {
    setTraceFixtureResolver(undefined);
    uninstallReplay();
    await up.close();
  });
  beforeEach(() => resetRunIndexes());

  const callModel = async (q: string) => {
    const res = await fetch(`${up.url}/v1/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q }),
    });
    const body = (await res.json()) as { n: number };
    emit({ type: "model_call", model: "m", usage: { input_tokens: 1, output_tokens: 1 } });
    return body.n;
  };
  const opts: TraceOptions = { instrument: false, replay: { hosts: ["127.0.0.1"] } };

  it("records in auto mode, replays after, and fails a replay miss", async () => {
    const store = memoryFixtureStore();
    setTraceFixtureResolver(() => ({ path: "/virtual/__fixtures__/t/refunds.fixture.json", id: "refunds" }));
    const first = await trace(() => callModel("hello"), { ...opts, store, mode: "auto" });
    const second = await trace(() => callModel("again"), { ...opts, store, mode: "auto" });
    expect([first.output, second.output]).toEqual([1, 2]);
    const fixture = store.files.get("/virtual/__fixtures__/t/refunds.fixture.json");
    expect(fixture?.runs).toHaveLength(2);
    expect(fixture?.id).toBe("refunds");

    resetRunIndexes();
    const hits = up.seen.length;
    const replayed = await trace(() => callModel("hello"), { ...opts, store, mode: "replay" });
    expect(replayed.output).toBe(1);
    expect(up.seen.length).toBe(hits);

    resetRunIndexes();
    await expect(trace(() => callModel("changed"), { ...opts, store, mode: "replay" })).rejects.toThrow(
      expect.objectContaining({ code: "evals.recording_miss" }),
    );
  });

  it("replay without a recording is fixture_missing; live and fixture:false never record", async () => {
    const store = memoryFixtureStore();
    await expect(
      trace(() => callModel("x"), { ...opts, store, mode: "replay", fixture: "/v/none.fixture.json" }),
    ).rejects.toBeInstanceOf(ViewportError);
    await trace(() => callModel("x"), { ...opts, store, mode: "live", fixture: "/v/live.fixture.json" });
    await trace(() => callModel("x"), { ...opts, store, mode: "record", fixture: false });
    expect(store.files.size).toBe(0);
    await trace(() => callModel("x"), { ...opts, store, mode: "record", fixture: "/v/explicit.fixture.json" });
    expect(store.files.get("/v/explicit.fixture.json")?.id).toBe("explicit");
  });

  it("records the trajectory of a failing run before rethrowing", async () => {
    const store = memoryFixtureStore();
    await expect(
      trace(
        async () => {
          await callModel("x");
          throw new TypeError("bad");
        },
        { ...opts, store, mode: "record", fixture: "/v/fail.fixture.json" },
      ),
    ).rejects.toThrow("bad");
    expect(store.files.get("/v/fail.fixture.json")?.runs[0]?.trajectory.error).toEqual({
      type: "TypeError",
      message: "bad",
    });
  });

  it("slugs test names identically to Python", () => {
    expect(slug("refunds > a damaged order (gold tier)")).toBe("refunds-a-damaged-order-gold-tier");
    expect(slug("Crème brûlée")).toBe("creme-brulee");
    expect(slug("???")).toBe("test");
  });
});

describe("dedupeToolCalls", () => {
  it("keeps the framework tool call and fills what it lacks from the client one", async () => {
    const { dedupeEvents } = await import("../src/trace/index.js");
    const src = (s: string) => ({ "viewport.evals.source": s });
    const out = dedupeEvents([
      { type: "tool_call", call_id: "c1", tool_name: "x", args: {}, latency_ms: 5, attributes: src("client") },
      { type: "tool_call", call_id: "c1", tool_name: "x", args: {}, result: 1, attributes: src("framework") },
      { type: "tool_call", call_id: "c2", tool_name: "y", args: {}, attributes: src("client") },
    ] as never);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ call_id: "c1", result: 1, latency_ms: 5, attributes: src("framework") });
    expect(out[1]).toMatchObject({ call_id: "c2" });
  });

  it("merges a core-recorded tool called from inside a framework function tool of the same name", async () => {
    const { dedupeEvents } = await import("../src/trace/index.js");
    const fw = { "viewport.evals.source": "framework" };
    const out = dedupeEvents([
      { type: "world_change", world: "w", changes: [], parent_id: "core1", tool_call_id: "core1" },
      { type: "tool_call", id: "core1", tool_name: "x", args: { a: 1 }, started_at: "2026-01-01T00:00:00.000Z" },
      {
        type: "tool_call",
        id: "oai1",
        parent_id: "agent",
        call_id: "c1",
        tool_name: "x",
        args: { a: 1 },
        attributes: fw,
      },
      { type: "agent", id: "agent", name: "a", attributes: fw },
    ] as never);
    expect(out.map((e) => e.type)).toEqual(["world_change", "tool_call", "agent"]);
    expect(out[1]).toEqual({
      type: "tool_call",
      id: "core1",
      parent_id: "agent",
      call_id: "c1",
      tool_name: "x",
      args: { a: 1 },
      started_at: "2026-01-01T00:00:00.000Z",
    });
    expect(out[0]).toMatchObject({ parent_id: "core1", tool_call_id: "core1" });
  });

  it("matches by nesting and by time when the arguments differ, and repoints children of the dropped call", async () => {
    const { dedupeEvents } = await import("../src/trace/index.js");
    const fw = { "viewport.evals.source": "framework" };
    const nested = dedupeEvents([
      { type: "tool_call", id: "f1", tool_name: "x", args: { raw: "1" }, attributes: fw },
      { type: "tool_call", id: "m1", parent_id: "f1", tool_name: "x", args: { n: 1 } },
      { type: "world_change", world: "w", changes: [], parent_id: "m1" },
    ] as never);
    expect(nested).toHaveLength(2);
    expect(nested[0]).toMatchObject({ id: "m1", args: { n: 1 } });
    expect(nested[0]).not.toHaveProperty("parent_id");
    const timed = dedupeEvents([
      {
        type: "tool_call",
        id: "m1",
        tool_name: "x",
        args: { n: 1 },
        started_at: "2026-01-01T00:00:00.002Z",
        latency_ms: 3,
      },
      {
        type: "tool_call",
        id: "f1",
        tool_name: "x",
        args: { raw: "1" },
        started_at: "2026-01-01T00:00:00.001Z",
        latency_ms: 5,
        attributes: fw,
      },
      { type: "note", parent_id: "f1" },
    ] as never);
    expect(timed.map((e) => (e as { id?: string }).id ?? (e as { parent_id?: string }).parent_id)).toEqual([
      "m1",
      "m1",
    ]);
  });

  it("never merges calls of different tools, with different call ids, or from one source", async () => {
    const { dedupeEvents } = await import("../src/trace/index.js");
    const fw = { "viewport.evals.source": "framework" };
    const events = [
      { type: "tool_call", id: "m1", tool_name: "inner", args: {} },
      { type: "tool_call", id: "f1", tool_name: "outer", args: {}, attributes: fw },
      { type: "tool_call", id: "m2", call_id: "a", tool_name: "x", args: {} },
      { type: "tool_call", id: "f2", call_id: "b", tool_name: "x", args: {}, attributes: fw },
      { type: "tool_call", id: "m3", tool_name: "y", args: {} },
      { type: "tool_call", id: "m4", tool_name: "y", args: {} },
    ];
    expect(dedupeEvents(events as never)).toHaveLength(6);
  });

  it("pairs repeated calls with equal arguments one to one, in order", async () => {
    const { dedupeEvents } = await import("../src/trace/index.js");
    const fw = { "viewport.evals.source": "framework" };
    const out = dedupeEvents([
      { type: "tool_call", id: "m1", tool_name: "x", args: { a: 1 } },
      { type: "tool_call", id: "f1", tool_name: "x", args: { a: 1 }, attributes: fw },
      { type: "tool_call", id: "m2", tool_name: "x", args: { a: 1 } },
      { type: "tool_call", id: "f2", tool_name: "x", args: { a: 1 }, attributes: fw },
      { type: "tool_call", id: "f3", tool_name: "x", args: { a: 2 }, attributes: fw },
    ] as never);
    expect(out.map((e) => (e as { id: string }).id)).toEqual(["m1", "m2", "f3"]);
  });
});

describe("approvals and gated actions", () => {
  const t = new Trace({
    events: [
      { type: "model_call", model: "m" },
      { type: "approval", tool_name: "read_file", decision: "allow", status: "allowed" },
      { type: "approval", tool_name: "send_sms", approval_id: "ap1", decision: "ask", status: "pending" },
      { type: "approval", tool_name: "send_sms", approval_id: "ap1", decision: "ask", status: "approved" },
      { type: "approval", tool_name: "delete_account", decision: "deny" },
    ],
  } as Trajectory);

  it("t.approvals holds human approvals once each, as the latest event; t.gated holds every policy outcome", () => {
    expect(t.approvals.map((a) => [a.tool_name, a.status])).toEqual([["send_sms", "approved"]]);
    expect(t.gated.map((a) => a.tool_name)).toEqual(["read_file", "send_sms", "send_sms", "delete_account"]);
  });
});
