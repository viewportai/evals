/**
 * World vectors (spec/conformance/worlds): the diff, path formatting, pack descriptors and tool semantics, run the
 * same way in both languages. Python's `viewportai.evals._world._conformance` produces the same output byte for byte.
 */
import { deepEqual, type Event, emit, ViewportError, withSink } from "@viewportai/core";
import { packs } from "../worlds/index.js";
import { applyChanges, diffState } from "./diff.js";
import { formatWorldPath, parseWorldPath } from "./paths.js";
import { type AnyWorld, defineWorld, WorldError } from "./world.js";

/**
 * `conformance/ledger`: a world whose tools exercise rollback and faults. `append` adds an item; `append_then_fail`
 * adds one and raises `WorldError(code)`; `append_then_crash` adds one and raises a `Kaput` error; `leak` puts NaN
 * in the state; `clear` empties the list; `emit_inside` emits a `note` event while the call is open.
 */
const ledger = defineWorld<{ items: string[]; count: number }>({ name: "ledger", state: { items: [], count: 0 } })
  .tool(
    "append",
    { input_schema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } },
    (state, { item }) => {
      state.items.push(item);
      state.count += 1;
      return { count: state.count };
    },
  )
  .tool(
    "append_then_fail",
    {
      input_schema: {
        type: "object",
        properties: { item: { type: "string" }, code: { type: "string" } },
        required: ["item", "code"],
      },
    },
    (state, { item, code }) => {
      state.items.push(item);
      throw new WorldError(code, `refused ${item}`);
    },
  )
  .tool(
    "append_then_crash",
    { input_schema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } },
    (state, { item }) => {
      state.items.push(item);
      throw Object.assign(new Error(`crashed on ${item}`), { name: "Kaput" });
    },
  )
  .tool("leak", { input_schema: { type: "object" } }, (state) => {
    state.count = Number.NaN;
    return null;
  })
  .tool("clear", { input_schema: { type: "object" } }, (state) => {
    state.items = [];
    return null;
  })
  .tool("emit_inside", { input_schema: { type: "object" } }, () => {
    emit({ type: "note" } as unknown as Event);
    return null;
  });

/** Worlds only the conformance harness registers, next to the packs. */
export const CONFORMANCE_WORLDS: Readonly<Record<string, AnyWorld>> = { "conformance/ledger": ledger };

const resolve = (use: string): AnyWorld => {
  const w = CONFORMANCE_WORLDS[use] ?? packs[use];
  if (!w) throw new Error(`conformance: unknown world ${use}`);
  return w;
};

export interface WorldVector {
  name: string;
  diff?: { before: unknown; after: unknown };
  paths?: string[];
  descriptors?: string;
  world?: { use: string; seed?: Record<string, unknown>; name?: string };
  calls?: Array<{ tool: string; args?: unknown }>;
  expected?: unknown;
}

const errorOf = (err: unknown): { type: string; message: string } =>
  err instanceof ViewportError
    ? { type: err.code, message: err.message }
    : err instanceof Error
      ? { type: err.name, message: err.message }
      : { type: "Error", message: String(err) };

/** Events without ids and timing; `parent_id` and `tool_call_id` become the index of the event they name. */
function normalizeEvents(events: readonly Event[]): Record<string, unknown>[] {
  const index = new Map(events.map((e, i) => [e.id as string, i]));
  return events.map((e) => {
    const { id: _id, started_at: _s, latency_ms: _l, ...rest } = e as unknown as Record<string, unknown>;
    for (const k of ["parent_id", "tool_call_id"]) if (k in rest) rest[k] = index.get(rest[k] as string) ?? null;
    return rest;
  });
}

function pathView(p: string): Record<string, unknown> {
  const view = (r: ReturnType<typeof parseWorldPath>) => (r.ok ? formatWorldPath(r.segments) : { error: r.message });
  return { path: p, concrete: view(parseWorldPath(p, true)), pattern: view(parseWorldPath(p, false)) };
}

export async function runWorldVector(v: WorldVector): Promise<unknown> {
  if (v.diff) {
    const changes = diffState(v.diff.before, v.diff.after);
    const replayed = applyChanges(v.diff.before, changes);
    return { changes, replays: replayed.ok && deepEqual(replayed.state, v.diff.after) };
  }
  if (v.paths) return v.paths.map(pathView);
  if (v.descriptors !== undefined) {
    const w = resolve(v.descriptors);
    return {
      name: w.name,
      description: w.description ?? null,
      invariants: w.invariants,
      state: w.state,
      tools: w
        .create()
        .tools.map((t) => ({ name: t.name, description: t.description ?? null, input_schema: t.input_schema })),
    };
  }
  if (!v.world) throw new Error(`conformance: world vector ${v.name} has nothing to run`);
  const w = resolve(v.world.use).create(v.world.seed, v.world.name === undefined ? {} : { name: v.world.name });
  const events: Event[] = [];
  const calls: unknown[] = [];
  await withSink(
    (e) => events.push(e),
    async () => {
      for (const c of v.calls ?? []) {
        try {
          calls.push({ result: (await w.tool(c.tool).execute(c.args ?? {})) ?? null });
        } catch (err) {
          calls.push({ error: errorOf(err) });
        }
      }
    },
  );
  let end: unknown;
  try {
    end = { state: w.state, changed: w.changed };
  } catch (err) {
    end = { error: errorOf(err) };
  }
  return { calls, events: normalizeEvents(events), faults: w.faults.map(({ tool, error }) => ({ tool, error })), end };
}
