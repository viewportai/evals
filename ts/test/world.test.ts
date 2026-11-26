import { trace as coreTrace, type Event, ViewportError, withSink } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorld, WorldError } from "../src/index.js";
import { applyChanges, diffState, jsonIssue, mergeSeed } from "../src/world/diff.js";
import { compareSegments, formatWorldPath, isUnder, overlaps, parseWorldPath, WILDCARD } from "../src/world/paths.js";

interface Shop {
  orders: Record<string, { status: string; total: number }>;
  refunds: Record<string, { order_id: string; amount: number }>;
  log?: string[];
}

const shop = defineWorld<Shop>({
  name: "shop",
  state: { orders: { "A-1001": { status: "delivered", total: 42.5 } }, refunds: {} },
})
  .tool(
    "issue_refund",
    {
      description: "Refund an order.",
      input_schema: {
        type: "object",
        properties: { order_id: { type: "string" }, amount: { type: "number" } },
        required: ["order_id", "amount"],
      },
    },
    (state, { order_id, amount }) => {
      const order = state.orders[order_id];
      if (!order) throw new WorldError("not_found", `no order ${order_id}`);
      if (amount > order.total) {
        order.status = "half-written"; // mutated before failing: must roll back
        throw new WorldError("invalid_amount", `refund ${amount} is more than ${order.total}`);
      }
      const id = `R-${order_id.slice(2)}`;
      state.refunds[id] = { order_id, amount };
      order.status = "refunded";
      return { refund_id: id, order: state.orders[order_id] };
    },
  )
  .tool("crash", { input_schema: { type: "object" } }, (state) => {
    state.refunds.x = { order_id: "x", amount: 1 };
    throw new TypeError("boom");
  })
  .tool("leak", { input_schema: { type: "object" } }, (state) => {
    (state as unknown as Record<string, unknown>).when = new Date(0);
    return null;
  })
  .tool("look", { input_schema: { type: "object" } }, (state) => state.orders)
  .tool(
    "slow_append",
    { input_schema: { type: "object", properties: { item: { type: "string" }, ms: { type: "integer" } } } },
    async (state, { item, ms }) => {
      const log = state.log ?? [];
      await new Promise((r) => setTimeout(r, ms ?? 0));
      state.log = [...log, item ?? ""];
      return state.log.length;
    },
  );

async function capture<T>(fn: () => Promise<T>): Promise<{ value: T; events: Event[] }> {
  const events: Event[] = [];
  const value = await withSink((e) => events.push(e), fn);
  return { value, events };
}

describe("defineWorld", () => {
  it("validates names and state", () => {
    expect(() => defineWorld({ name: "1bad", state: {} })).toThrow(/must be letters/);
    expect(() => defineWorld({ name: "ok", state: [] as unknown as object })).toThrow(/JSON object/);
    expect(() => defineWorld({ name: "ok", state: { d: new Date(0) } })).toThrow(/a Date at \$\.d/);
    expect(() => defineWorld({ name: "ok", state: { n: Number.NaN } })).toThrow(/NaN at \$\.n/);
    expect(() => shop.tool("look", { input_schema: { type: "object" } }, () => null)).toThrow(/already has a tool/);
    expect(() => shop.tool("", { input_schema: { type: "object" } }, () => null)).toThrow(/non-empty name/);
    expect(() => shop.create({}, { name: "no spaces" })).toThrow(/instance name/);
  });

  it("is immutable: tool() and extend() return new worlds", () => {
    const base = defineWorld({ name: "base", state: { n: 0 } });
    const more = base.tool("noop", { input_schema: { type: "object" } }, () => null);
    expect(base.toolNames).toEqual([]);
    expect(more.toolNames).toEqual(["noop"]);
    const renamed = more.extend({ name: "other", invariants: [{ name: "x", never: { tool: "noop" } }] });
    expect(renamed.name).toBe("other");
    expect(renamed.toolNames).toEqual(["noop"]);
    expect(renamed.invariants).toHaveLength(1);
    expect(more.extend().name).toBe("base");
    const copy = base.state;
    copy.n = 5;
    expect(base.state.n).toBe(0);
  });

  it("deep-merges a seed over the default state; arrays and scalars replace", () => {
    const w = shop.create({ orders: { "A-2": { status: "new", total: 1 } }, log: ["a"] });
    expect(Object.keys(w.state.orders).sort()).toEqual(["A-1001", "A-2"]);
    expect(w.state.log).toEqual(["a"]);
    expect(w.changed).toEqual([]);
    expect(() => shop.create({ orders: { bad: { status: "x", total: Number.POSITIVE_INFINITY } } })).toThrow(
      /Infinity/,
    );
    expect(() => shop.initialState([] as unknown as Shop)).toThrow(/seed must be a JSON object/);
  });
});

describe("world instances", () => {
  it("applies a call, emits one world_change under the tool call, and tracks changes", async () => {
    const w = shop.create();
    const { value, events } = await capture(() => w.tool("issue_refund").execute({ order_id: "A-1001", amount: 10 }));
    expect(value).toEqual({ refund_id: "R-1001", order: { status: "refunded", total: 42.5 } });
    const call = events.find((e) => e.type === "tool_call") as Event & { id: string };
    const change = events.find((e) => (e.type as string) === "world_change") as unknown as Record<string, unknown>;
    expect(change).toMatchObject({ world: "shop", tool_call_id: call.id, parent_id: call.id });
    expect(change.changes).toEqual([
      { op: "replace", path: "$.orders['A-1001'].status", before: "delivered", after: "refunded" },
      { op: "add", path: "$.refunds['R-1001']", after: { order_id: "A-1001", amount: 10 } },
    ]);
    expect(w.changed).toEqual(["$.orders['A-1001'].status", "$.refunds['R-1001']"]);
    expect(w.history).toEqual([{ tool: "issue_refund", tool_call_id: call.id, changes: change.changes }]);
    expect(w.initial.refunds).toEqual({});
  });

  it("returns a copy of results, so the model cannot edit the state through them", async () => {
    const w = shop.create();
    const orders = (await w.tool("look").execute({})) as Shop["orders"];
    (orders["A-1001"] as { status: string }).status = "hacked";
    expect(w.state.orders["A-1001"]?.status).toBe("delivered");
  });

  it("commits a copy of the draft, so a handler that keeps it cannot edit the state later", async () => {
    let kept: { n: number } | undefined;
    const counter = defineWorld<{ n: number }>({ name: "counter", state: { n: 0 } }).tool(
      "bump",
      { description: "Add one.", input_schema: { type: "object" } },
      (state) => {
        state.n++;
        kept = state;
      },
    );
    const w = counter.create();
    await w.tool("bump").execute({});
    (kept as { n: number }).n = 99;
    expect(w.state.n).toBe(1);
    expect(w.changed).toEqual(["$.n"]);
  });

  it("rolls back a WorldError and emits nothing; the error is the model's to read", async () => {
    const w = shop.create();
    const { events } = await capture(async () => {
      await expect(w.tool("issue_refund").execute({ order_id: "A-1001", amount: 99 })).rejects.toMatchObject({
        name: "WorldError",
        code: "invalid_amount",
      });
    });
    expect(events.map((e) => e.type)).toEqual(["tool_call"]);
    expect((events[0] as { error?: unknown }).error).toEqual({
      type: "invalid_amount",
      message: "refund 99 is more than 42.5",
    });
    expect(w.state.orders["A-1001"]?.status).toBe("delivered");
    expect(w.faults).toEqual([]);
    expect(new WorldError("x", "y")).toBeInstanceOf(ViewportError);
  });

  it("records any other exception as a fault: rolled back, rethrown, and end-state reads throw", async () => {
    const w = shop.create();
    const { events } = await capture(async () => {
      await expect(w.tool("crash").execute({})).rejects.toThrow("boom");
    });
    const fault = events.find((e) => (e.type as string) === "world_fault") as unknown as Record<string, unknown>;
    expect(fault).toMatchObject({ world: "shop", tool_name: "crash", error: { type: "TypeError", message: "boom" } });
    expect(w.faults).toEqual([
      { tool: "crash", tool_call_id: fault.tool_call_id, error: { type: "TypeError", message: "boom" } },
    ]);
    expect(w.initial.refunds).toEqual({});
    expect(() => w.state).toThrow(/crash raised TypeError: boom; the call was rolled back/);
    expect(() => w.changed).toThrow(/evals|rolled back/);
    expect(() => w.changes).toThrow(ViewportError);
  });

  it("treats state that stops being JSON as a fault", async () => {
    const w = shop.create();
    await expect(w.tool("leak").execute({})).rejects.toThrow(/leak left a Date at \$\.when/);
    expect(w.faults[0]?.error.type).toBe("evals.world_invalid");
  });

  it("serializes calls per instance", async () => {
    const w = shop.create();
    const results = await Promise.all([
      w.tool("slow_append").execute({ item: "a", ms: 20 }),
      w.tool("slow_append").execute({ item: "b", ms: 0 }),
      w.tool("slow_append").execute({ item: "c", ms: 5 }),
    ]);
    expect(results).toEqual([1, 2, 3]);
    expect(w.state.log).toEqual(["a", "b", "c"]);
    expect(w.history.map((h) => h.changes.map((c) => c.path))).toEqual([["$.log"], ["$.log[1]"], ["$.log[2]"]]);
  });

  it("keeps instances isolated and names them", async () => {
    const a = shop.create();
    const b = shop.create({}, { name: "backup" });
    const { events } = await capture(() => b.tool("issue_refund").execute({ order_id: "A-1001", amount: 1 }));
    expect(a.changed).toEqual([]);
    expect(b.changed).toHaveLength(2);
    const change = events.find((e) => (e.type as string) === "world_change") as unknown as { world: string };
    expect(change.world).toBe("backup");
    expect(() => a.tool("issue_refnd")).toThrow(/Did you mean "issue_refund"/);
    expect(() => a.tool("zzzzzzzz")).toThrow(/has no tool "zzzzzzzz"$/);
  });

  it("works without a sink and inside core's trace", async () => {
    const w = shop.create();
    await w.tool("issue_refund").execute({ order_id: "A-1001", amount: 1 });
    expect(w.history[0]?.tool_call_id).toBeUndefined();
    const traced = await coreTrace(() => w.tool("issue_refund").execute({ order_id: "A-1001", amount: 2 }));
    const types = traced.trajectory.events.map((e) => e.type as string);
    // A child event is delivered when emitted; the tool_call span is delivered when it closes, after it.
    expect(types).toEqual(["world_change", "tool_call"]);
  });

  it("validates arguments with core before the handler runs, including a Standard Schema", async () => {
    const zw = defineWorld({ name: "counter", state: { n: 0 } }).tool(
      "add",
      { input_schema: z.object({ by: z.number().int().positive() }) },
      (state, { by }) => {
        state.n += by;
        return state.n;
      },
    );
    const w = zw.create();
    expect(await w.tool("add").execute({ by: 2 })).toBe(2);
    await expect(w.tool("add").execute({ by: -1 })).rejects.toMatchObject({ code: "core.tool_args_invalid" });
    await expect(shop.create().tool("issue_refund").execute({ order_id: 1 })).rejects.toMatchObject({
      code: "core.tool_args_invalid",
    });
    expect(w.tools[0]?.input_schema).toMatchObject({ type: "object" });
  });
});

describe("diff", () => {
  it("emits add, remove and replace in structural order", () => {
    expect(
      diffState(
        { b: 1, a: { x: [1, 2, 3] }, gone: true, "odd key": "x", list: [1] },
        { b: 2, a: { x: [1, 9] }, added: null, "odd key": "x", list: [1, { y: 1 }] },
      ),
    ).toEqual([
      { op: "replace", path: "$.a.x[1]", before: 2, after: 9 },
      { op: "remove", path: "$.a.x[2]", before: 3 },
      { op: "add", path: "$.added", after: null },
      { op: "replace", path: "$.b", before: 1, after: 2 },
      { op: "remove", path: "$.gone", before: true },
      { op: "add", path: "$.list[1]", after: { y: 1 } },
    ]);
    expect(diffState({ a: [1] }, { a: { 0: 1 } })).toEqual([
      { op: "replace", path: "$.a", before: [1], after: { 0: 1 } },
    ]);
    expect(diffState({ n: 1 }, { n: 1.0 })).toEqual([]);
    expect(diffState({ t: true }, { t: 1 })).toEqual([{ op: "replace", path: "$.t", before: true, after: 1 }]);
  });

  it("orders keys by code point, not UTF-16", () => {
    const paths = diffState({}, { "\u{1F600}": 1, ﬁ: 2, b: 3 }).map((c) => c.path);
    expect(paths).toEqual(["$.b", "$['ﬁ']", "$['\u{1F600}']"]);
  });

  it("replays changes back onto the initial state", () => {
    const before = { a: [1, 2, 3, 4], o: { k: 1, gone: 2 }, s: "x" };
    const after = { a: [9, 2], o: { k: 1, n: [] }, s: { now: "object" } };
    const r = applyChanges(before, diffState(before, after));
    expect(r).toEqual({ ok: true, state: after });
    expect(applyChanges({}, [{ op: "replace", path: "$.missing.x", after: 1 }])).toEqual({
      ok: false,
      path: "$.missing.x",
    });
    expect(applyChanges({ a: 1 }, [{ op: "add", path: "$.a", after: 1 }])).toEqual({ ok: false, path: "$.a" });
    expect(applyChanges({}, [{ op: "remove", path: "$.a" }])).toEqual({ ok: false, path: "$.a" });
    expect(applyChanges({ a: [] }, [{ op: "add", path: "$.a[3]", after: 1 }])).toEqual({ ok: false, path: "$.a[3]" });
    expect(applyChanges({ a: [1] }, [{ op: "add", path: "$.a[0]", after: 1 }])).toEqual({ ok: false, path: "$.a[0]" });
    expect(applyChanges({ a: 1 }, [{ op: "add", path: "$.a[0]", after: 1 }])).toEqual({ ok: false, path: "$.a[0]" });
    expect(applyChanges({}, [{ op: "add", path: "not a path", after: 1 }])).toEqual({ ok: false, path: "not a path" });
  });

  it("checks, copies and merges JSON", () => {
    expect(jsonIssue({ a: [1, { b: undefined }] })).toEqual({ path: "$.a[1].b", found: "undefined" });
    expect(jsonIssue({ big: 2 ** 60 })).toEqual({ path: "$.big", found: "an integer beyond 2^53" });
    expect(jsonIssue({ f: () => 1 })).toEqual({ path: "$.f", found: "a function" });
    expect(jsonIssue(Object.create(null))).toBeUndefined();
    expect(jsonIssue(new Map())).toEqual({ path: "$", found: "a Map" });
    const merged = mergeSeed({ a: { b: 1, c: [1] } }, JSON.parse('{"a":{"c":[2]},"__proto__":{"x":1}}')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(merged)).toEqual(["a", "__proto__"]);
    expect(merged.a).toEqual({ b: 1, c: [2] });
    expect(mergeSeed({ a: 1 }, [1])).toEqual([1]);
  });
});

describe("paths", () => {
  it("formats one canonical way", () => {
    expect(formatWorldPath([])).toBe("$");
    expect(formatWorldPath(["refunds", "R-1001", 0, WILDCARD, "it's", "a\\b", "\n\u0001"])).toBe(
      "$.refunds['R-1001'][0].*['it\\'s']['a\\\\b']['\\n\\u0001']",
    );
  });

  it("parses authored paths back to the same segments", () => {
    const text = formatWorldPath(["it's", "x y", 3]);
    expect(parseWorldPath(text, true)).toEqual({ ok: true, segments: ["it's", "x y", 3] });
    expect(parseWorldPath('$["refunds"].*', false)).toEqual({ ok: true, segments: ["refunds", WILDCARD] });
    expect(parseWorldPath("$.a.*", true)).toEqual({
      ok: false,
      message: "wildcards are not allowed here; list concrete paths",
    });
    expect(parseWorldPath("$.a[-1]", false)).toEqual({ ok: false, message: "negative indexes are not allowed here" });
    expect(parseWorldPath("refunds", false)).toEqual({
      ok: false,
      message: 'invalid JSONPath "refunds" at position 0: must start with "$"',
    });
  });

  it("sorts and matches structurally", () => {
    expect(compareSegments(["a", 2], ["a", 10])).toBeLessThan(0);
    expect(compareSegments([1], ["a"])).toBeLessThan(0);
    expect(compareSegments(["a"], [1])).toBeGreaterThan(0);
    expect(compareSegments(["a"], ["a", "b"])).toBeLessThan(0);
    expect(compareSegments(["b"], ["a"])).toBeGreaterThan(0);
    expect(isUnder(["a", "b", "c"], ["a", WILDCARD])).toBe(true);
    expect(isUnder(["a"], ["a", "b"])).toBe(false);
    expect(isUnder(["ab"], ["a"])).toBe(false);
    expect(overlaps(["a"], ["a", "b"])).toBe(true);
    expect(overlaps(["a", "c"], ["a", "b"])).toBe(false);
  });
});
