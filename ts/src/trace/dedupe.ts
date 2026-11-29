/**
 * Dedupe model calls seen by more than one capture layer (DESIGN 9). A framework adapter and a client wrapper can
 * both see the same request; the trace keeps the higher-level event and fills its missing usage from the other.
 *
 * Adapters mark their source in `attributes["viewport.evals.source"]`: `framework` > `client` > `spans`. Events
 * without a source are `manual` (hand-emitted, or from a core span) and rank above all of them: they are what the
 * user meant, and an adapter that saw the same call is the duplicate. Matching is by `response_id`;
 * without one, a lower-level event with the same model and token counts as an unmatched higher-level event is a
 * duplicate.
 */
import { type Event, type ModelCallEvent, stableJson, type Usage } from "@viewportai/core";

export const SOURCE_ATTRIBUTE = "viewport.evals.source";
export type CaptureSource = "manual" | "framework" | "client" | "spans";

const RANK: Readonly<Record<CaptureSource, number>> = { manual: 4, framework: 3, client: 2, spans: 1 };

export function sourceOf(e: Event): CaptureSource {
  const s = (e.attributes as Record<string, unknown> | undefined)?.[SOURCE_ATTRIBUTE];
  return s === "client" || s === "spans" || s === "framework" ? s : "manual";
}

const rank = (e: Event): number => RANK[sourceOf(e)];

function fillUsage(into: ModelCallEvent, from: ModelCallEvent): ModelCallEvent {
  if (from.usage === undefined) return into;
  const usage: Usage = { ...from.usage, ...(into.usage ?? {}) };
  return { ...into, usage };
}

const sameCounts = (a: ModelCallEvent, b: ModelCallEvent): boolean =>
  a.model === b.model &&
  (a.usage?.input_tokens ?? 0) === (b.usage?.input_tokens ?? 0) &&
  (a.usage?.output_tokens ?? 0) === (b.usage?.output_tokens ?? 0);

function interval(e: Event): [number, number] | undefined {
  const start = typeof e.started_at === "string" ? Date.parse(e.started_at) : Number.NaN;
  if (Number.isNaN(start) || typeof e.latency_ms !== "number") return undefined;
  return [start, start + e.latency_ms];
}

/** Events with duplicate model calls removed. Order is preserved; the kept event takes the position of the winner. */
export function dedupeModelCalls(events: readonly Event[]): Event[] {
  const calls = events
    .map((e, i) => [e, i] as const)
    .filter((x): x is readonly [ModelCallEvent, number] => x[0].type === "model_call");
  if (calls.length < 2 || new Set(calls.map(([e]) => sourceOf(e))).size < 2) return [...events];

  const drop = new Set<number>();
  const replace = new Map<number, ModelCallEvent>();
  const current = (i: number): ModelCallEvent => replace.get(i) ?? (events[i] as ModelCallEvent);

  // 1. Same response id: keep the highest rank.
  const byId = new Map<string, number[]>();
  for (const [e, i] of calls) {
    if (typeof e.response_id !== "string") continue;
    const list = byId.get(e.response_id) ?? [];
    list.push(i);
    byId.set(e.response_id, list);
  }
  for (const group of byId.values()) {
    if (group.length < 2 || new Set(group.map((i) => sourceOf(events[i] as Event))).size < 2) continue;
    const winner = group.reduce((best, i) => (rank(events[i] as Event) > rank(events[best] as Event) ? i : best));
    for (const i of group) {
      if (i === winner || sourceOf(events[i] as Event) === sourceOf(events[winner] as Event)) continue;
      replace.set(winner, fillUsage(current(winner), events[i] as ModelCallEvent));
      drop.add(i);
    }
  }

  // 2. Nested: a lower-level model call inside a higher-level model call's span (a hand-written model_call span
  //    around a framework model call) is the same call.
  const indexOf = new Map<string, number>();
  for (const [e, i] of calls) if (typeof e.id === "string") indexOf.set(e.id, i);
  for (const [e, i] of calls) {
    const j = typeof e.parent_id === "string" ? indexOf.get(e.parent_id) : undefined;
    if (drop.has(i) || j === undefined || drop.has(j) || rank(events[j] as Event) <= rank(e)) continue;
    replace.set(j, fillUsage(current(j), e));
    drop.add(i);
  }

  // 3. Contained: a lower-level call that ran entirely within an unmatched higher-level call's time span (a
  //    hand-written model_call span timing a framework call; the two name the model differently).
  const contained = new Set<number>();
  for (const [e, i] of calls) {
    const inner = interval(e);
    if (drop.has(i) || inner === undefined) continue;
    for (const [h, j] of calls) {
      const outer = interval(h);
      if (
        drop.has(j) ||
        contained.has(j) ||
        outer === undefined ||
        rank(h) <= rank(e) ||
        (h.response_id !== undefined && e.response_id !== undefined) ||
        !(outer[0] <= inner[0] && inner[1] <= outer[1] + 1) // timestamps are floored to the ms
      )
        continue;
      contained.add(j);
      replace.set(j, fillUsage(current(j), e));
      drop.add(i);
      break;
    }
  }

  // 4. No shared id: a lower-level call with the same model and counts as an unmatched higher-level call.
  const claimed = new Set<number>();
  for (const [e, i] of calls) {
    if (drop.has(i) || sourceOf(e) === "manual") continue;
    const twin = calls.find(
      ([h, j]) =>
        !drop.has(j) &&
        !claimed.has(j) &&
        rank(h) > rank(e) &&
        (h.response_id === undefined || e.response_id === undefined) &&
        sameCounts(h, e),
    );
    if (twin === undefined) continue;
    claimed.add(twin[1]);
    replace.set(twin[1], fillUsage(current(twin[1]), e));
    drop.add(i);
  }

  return events.flatMap((e, i) => (drop.has(i) ? [] : [replace.get(i) ?? e]));
}

type ToolLike = Event & { id?: unknown; parent_id?: unknown; call_id?: unknown; tool_name?: unknown; args?: unknown };

const sameCall = (a: ToolLike, b: ToolLike): boolean =>
  a.tool_name === b.tool_name && !(typeof a.call_id === "string" && typeof b.call_id === "string");

const argsKey = (e: ToolLike): string | undefined => {
  try {
    return stableJson(e.args ?? null);
  } catch {
    return undefined;
  }
};

/**
 * Events with duplicate tool calls removed. Two layers often see one logical call: a client wrapper and a framework
 * adapter, or a framework function tool whose body calls a recorded core tool (a world tool) of the same name. Calls
 * from different sources are the same call when, in order:
 *
 * 1. they share the provider's `call_id`;
 * 2. one is the other's parent (`parent_id`) and they name the same tool;
 * 3. one ran entirely within the other's time span and they name the same tool;
 * 4. they name the same tool with equal arguments, paired first come first served.
 *
 * Rules 2 to 4 never pair two calls that carry different `call_id`s. The higher-ranked event is kept, at its own
 * position, and takes any field it lacks from the other (so a core-recorded call keeps its id and gains the
 * adapter's agent parent and call id). Events that pointed at the dropped call (`parent_id`, `tool_call_id`) point at
 * the kept one, so a nested `world_change` stays attached to the tool call.
 */
export function dedupeToolCalls(events: readonly Event[]): Event[] {
  const calls = events.map((e, i) => [e as ToolLike, i] as const).filter(([e]) => e.type === "tool_call");
  if (calls.length < 2 || new Set(calls.map(([e]) => sourceOf(e))).size < 2) return [...events];
  const drop = new Set<number>();
  const replace = new Map<number, Event>();
  const remap = new Map<string, string>();
  const current = (i: number): Event => replace.get(i) ?? (events[i] as Event);
  const merge = (a: number, b: number): void => {
    const [winner, loser] = rank(events[a] as Event) >= rank(events[b] as Event) ? [a, b] : [b, a];
    const kept = { ...(events[loser] as Event), ...current(winner) } as ToolLike;
    const lost = events[loser] as ToolLike;
    if (kept.parent_id === lost.id || kept.parent_id === (events[winner] as ToolLike).id) {
      // The pair was nested: the kept call takes the outer call's parent, never the other half of itself.
      const outer = kept.parent_id === lost.id ? lost : (events[winner] as ToolLike);
      if (outer.parent_id === undefined) delete kept.parent_id;
      else kept.parent_id = outer.parent_id;
    }
    const attributes = { ...(lost.attributes ?? {}), ...((current(winner) as ToolLike).attributes ?? {}) };
    delete attributes[SOURCE_ATTRIBUTE];
    if (sourceOf(events[winner] as Event) !== "manual")
      attributes[SOURCE_ATTRIBUTE] = sourceOf(events[winner] as Event);
    if (Object.keys(attributes).length > 0) kept.attributes = attributes;
    else delete kept.attributes;
    replace.set(winner, kept);
    drop.add(loser);
    if (typeof lost.id === "string" && typeof kept.id === "string" && lost.id !== kept.id) remap.set(lost.id, kept.id);
  };
  const open = (i: number, j: number): boolean =>
    i !== j && !drop.has(i) && !drop.has(j) && sourceOf(events[i] as Event) !== sourceOf(events[j] as Event);

  // 1. Same provider call id.
  const byCallId = new Map<string, number[]>();
  for (const [e, i] of calls) {
    if (typeof e.call_id !== "string") continue;
    const list = byCallId.get(e.call_id) ?? [];
    list.push(i);
    byCallId.set(e.call_id, list);
  }
  for (const group of byCallId.values()) {
    if (group.length < 2) continue;
    const winner = group.reduce((best, i) => (rank(events[i] as Event) > rank(events[best] as Event) ? i : best));
    for (const i of group) if (open(i, winner)) merge(winner, i);
  }

  // 2. Nested: the same tool called inside a call of itself from another layer.
  const indexOf = new Map<string, number>();
  for (const [e, i] of calls) if (typeof e.id === "string") indexOf.set(e.id, i);
  for (const [e, i] of calls) {
    const j = typeof e.parent_id === "string" ? indexOf.get(e.parent_id) : undefined;
    if (j !== undefined && open(i, j) && sameCall(e, events[j] as ToolLike)) merge(i, j);
  }

  // 3. Contained: the same tool ran within another layer's call of it.
  for (const [e, i] of calls) {
    const inner = interval(e);
    if (inner === undefined) continue;
    for (const [h, j] of calls) {
      const outer = interval(h);
      if (outer === undefined || !open(i, j) || !sameCall(e, h)) continue;
      if (outer[0] <= inner[0] && inner[1] <= outer[1] + 1) {
        // timestamps are floored to the ms
        merge(i, j);
        break;
      }
    }
  }

  // 4. Same tool, same arguments, first come first served (layers on different clocks).
  for (const [e, i] of calls) {
    const key = argsKey(e);
    if (drop.has(i) || key === undefined) continue;
    const twin = calls.find(([h, j]) => j > i && open(i, j) && sameCall(e, h) && argsKey(h) === key);
    if (twin !== undefined) merge(i, twin[1]);
  }

  const resolve = (id: unknown): unknown => {
    let out = id;
    for (let hops = 0; typeof out === "string" && remap.has(out) && hops < 100; hops++) out = remap.get(out);
    return out;
  };
  return events.flatMap((e, i) => {
    if (drop.has(i)) return [];
    const kept = replace.get(i) ?? e;
    if (remap.size === 0) return [kept];
    const r = kept as ToolLike & { tool_call_id?: unknown };
    const parent = resolve(r.parent_id);
    const toolCall = resolve(r.tool_call_id);
    if (parent === r.parent_id && toolCall === r.tool_call_id) return [kept];
    return [
      {
        ...kept,
        ...(parent !== undefined ? { parent_id: parent } : {}),
        ...(toolCall !== undefined ? { tool_call_id: toolCall } : {}),
      } as Event,
    ];
  });
}

/** Tool calls deduped by call id, nesting, time or arguments, then model calls by `response_id` or counts. What `trace()` applies. */
export const dedupeEvents = (events: readonly Event[]): Event[] => dedupeModelCalls(dedupeToolCalls(events));
