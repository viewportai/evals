/**
 * Read-only views over a core Trajectory that Evals' assertions need: typed event filters, agent subtrees,
 * aggregate usage and latency. Pure functions; Python has the same functions with the same semantics.
 */
import {
  type AgentEvent,
  type ApprovalEvent,
  eventsOf,
  modelCalls,
  type SkillLoadEvent,
  summarize,
  type Trajectory,
  toolCalls,
} from "@viewportai/core";

export { eventsOf, modelCalls, toolCalls };

export const toolNames = (t: Pick<Trajectory, "events">): string[] => toolCalls(t).map((c) => c.tool_name);

/** Skill loads that actually loaded (`status` absent or `loaded`). */
export const loadedSkills = (t: Pick<Trajectory, "events">): SkillLoadEvent[] =>
  eventsOf(t, "skill_load").filter((s) => s.status === undefined || s.status === "loaded");

/** True when a tool call ended in an error. */
export const failed = (e: { error?: unknown }): boolean => e.error !== undefined && e.error !== null;

/** Indices of every event that descends (through `parent_id`) from an `agent` event named `name`. */
export function agentSubtree(t: Pick<Trajectory, "events">, name: string): Set<number> {
  const parentOf = new Map<string, string | undefined>();
  for (const e of t.events) if (e.id !== undefined) parentOf.set(e.id, e.parent_id);
  const roots = new Set<string>();
  for (const e of t.events)
    if (e.type === "agent" && (e as AgentEvent).name === name && e.id !== undefined) roots.add(e.id);
  const memo = new Map<string, boolean>();
  const under = (id: string | undefined): boolean => {
    const seen: string[] = [];
    let result = false;
    while (id !== undefined) {
      if (roots.has(id)) {
        result = true;
        break;
      }
      const cached = memo.get(id);
      if (cached !== undefined) {
        result = cached;
        break;
      }
      if (seen.includes(id)) break; // a parent cycle in a malformed trajectory
      seen.push(id);
      id = parentOf.get(id);
    }
    for (const s of seen) memo.set(s, result);
    return result;
  };
  const out = new Set<number>();
  t.events.forEach((e, i) => {
    if (under(e.parent_id)) out.add(i);
  });
  return out;
}

/** Whether any `agent` event has this name. */
export const agentRan = (t: Pick<Trajectory, "events">, name: string): boolean =>
  t.events.some((e) => e.type === "agent" && (e as AgentEvent).name === name);

/**
 * The part of a trajectory produced under agent `name`: its descendant events, with the agent's last output and
 * error. Used by `agents.within`.
 */
export function within(t: Trajectory, name: string): Trajectory {
  const keep = agentSubtree(t, name);
  const events = t.events.filter((_, i) => keep.has(i));
  const agents = t.events.filter((e): e is AgentEvent => e.type === "agent" && (e as AgentEvent).name === name);
  const last = agents[agents.length - 1];
  const sub: Trajectory = { events };
  if (last?.output !== undefined) sub.output = last.output;
  if (last?.error) sub.error = last.error;
  return sub;
}

export interface TokenTotals {
  input_tokens: number;
  output_tokens: number;
  tokens: number;
}

export function tokenTotals(t: Trajectory): TokenTotals {
  const s = summarize(t);
  return { input_tokens: s.input_tokens, output_tokens: s.output_tokens, tokens: s.tokens };
}

/** Wall clock when recorded, else the sum of top-level event latencies (core's rule), else 0. */
export const latencyMs = (t: Trajectory): number => summarize(t).latency_ms ?? 0;

// ---------------------------------------------------------------- approvals and gated actions

/** An approval event's status; a policy-only event carries just a decision (`allow` is `allowed`). */
export function approvalStatus(a: { status?: string; decision?: string }): string {
  if (typeof a.status === "string") return a.status;
  return (
    ({ allow: "allowed", deny: "denied", ask: "pending" } as Record<string, string>)[a.decision ?? ""] ?? "pending"
  );
}

/** One human approval: its tool, its latest status and the event that carries it. */
export interface ApprovalRequest {
  tool_name: string;
  /** The latest event's status (`pending` then `approved` reads `approved`). */
  status: string;
  /** Index of its first event in `trajectory.events`. */
  index: number;
  /** Its latest event. */
  event: ApprovalEvent;
}

/**
 * Human approvals: `decision: ask` events with a tool name, once per `approval_id` (an event without one counts on
 * its own). HITL may emit `pending` at suspension and the terminal event later, both with the same `approval_id`.
 */
export function approvalRequests(t: Pick<Trajectory, "events">): ApprovalRequest[] {
  const out: ApprovalRequest[] = [];
  const byId = new Map<string, ApprovalRequest>();
  t.events.forEach((e, index) => {
    if (e.type !== "approval") return;
    const a = e as ApprovalEvent;
    if (a.decision !== "ask" || typeof a.tool_name !== "string") return;
    const prev = typeof a.approval_id === "string" ? byId.get(a.approval_id) : undefined;
    if (prev) {
      prev.status = approvalStatus(a);
      prev.event = a;
      return;
    }
    const r: ApprovalRequest = { tool_name: a.tool_name, status: approvalStatus(a), index, event: a };
    out.push(r);
    if (typeof a.approval_id === "string") byId.set(a.approval_id, r);
  });
  return out;
}

/** Every policy outcome: each approval event with a tool name (`allow`, `ask` and `deny` alike). */
export const gatedEvents = (t: Pick<Trajectory, "events">): ApprovalEvent[] =>
  eventsOf(t, "approval").filter((a) => typeof a.tool_name === "string");
