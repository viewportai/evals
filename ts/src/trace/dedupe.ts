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
import type { Event, ModelCallEvent, Usage } from "@viewportai/core";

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

/**
 * Events with duplicate tool calls removed. A client wrapper and a framework adapter both see one tool call when the
 * provider's call id is the same: the higher-level event is kept and takes any field it lacks from the other.
 */
export function dedupeToolCalls(events: readonly Event[]): Event[] {
  const byCallId = new Map<string, number[]>();
  events.forEach((e, i) => {
    const id = e.type === "tool_call" ? (e as { call_id?: unknown }).call_id : undefined;
    if (typeof id !== "string") return;
    const list = byCallId.get(id) ?? [];
    list.push(i);
    byCallId.set(id, list);
  });
  const drop = new Set<number>();
  const replace = new Map<number, Event>();
  for (const group of byCallId.values()) {
    if (group.length < 2 || new Set(group.map((i) => sourceOf(events[i] as Event))).size < 2) continue;
    const winner = group.reduce((best, i) => (rank(events[i] as Event) > rank(events[best] as Event) ? i : best));
    for (const i of group) {
      if (i === winner || sourceOf(events[i] as Event) === sourceOf(events[winner] as Event)) continue;
      replace.set(winner, { ...(events[i] as Event), ...(replace.get(winner) ?? (events[winner] as Event)) } as Event);
      drop.add(i);
    }
  }
  return events.flatMap((e, i) => (drop.has(i) ? [] : [replace.get(i) ?? e]));
}

/** Tool calls deduped by `call_id`, then model calls by `response_id` or counts. What `trace()` applies. */
export const dedupeEvents = (events: readonly Event[]): Event[] => dedupeModelCalls(dedupeToolCalls(events));
