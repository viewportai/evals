/**
 * Builds the timeline a `CaseTimeline` renders from a `Trajectory` value. Pure: no React, no I/O.
 *
 * - Events keep their file position (0-based index in `trajectory.events`); result files point at events by it.
 *   Repeated ids (at-least-once writers) are dropped, and their positions map to the first occurrence.
 * - Nesting is by `parent_id`, never by position (FOUNDATIONS 2.3). A missing parent or a cycle makes a root.
 * - `world_change` events nest under the tool call that caused them (`parent_id`, else `tool_call_id`).
 * - Failed invariants are pinned under each violation's event; failures that name no event are `unpinned`.
 * - `suspend` / `resume` pairs (same `wait_id`) collapse into one gap row; active and elapsed time are separate.
 * - Episodes (`episode_id`) become bands; an event without one inherits its parent's or the previous one's.
 * - Simulated runs (`viewport.evals.clock = "simulated"`) show virtual time; wall time reads `viewport.evals.wall_ms`.
 */
import {
  type ApprovalEvent,
  ATTR,
  type InvariantResult,
  type InvariantViolation,
  type ModelCallEvent,
  type ResumeEvent,
  type SuspendEvent,
  type Trajectory,
  type TrajectoryEvent,
} from "../contract/types.js";

export type Category =
  | "agent"
  | "model"
  | "tool"
  | "approval"
  | "skill"
  | "context"
  | "world"
  | "message"
  | "handoff"
  | "suspend"
  | "resume"
  | "generic";

export function categoryOf(type: string): Category {
  switch (type) {
    case "agent":
      return "agent";
    case "model_call":
      return "model";
    case "tool_call":
      return "tool";
    case "approval":
      return "approval";
    case "skill_load":
    case "skill_unload":
      return "skill";
    case "context_assembly":
      return "context";
    case "world_change":
    case "world_fault":
      return "world";
    case "message":
      return "message";
    case "handoff":
      return "handoff";
    case "suspend":
      return "suspend";
    case "resume":
      return "resume";
    default:
      return "generic";
  }
}

export type TimeMode = "virtual" | "wall";

export interface Gap {
  key: string;
  suspend: SuspendEvent;
  resume?: ResumeEvent;
  /** Elapsed-time offsets (ms from the trajectory start). */
  start: number;
  end: number;
  duration: number;
  /** True when no resume followed: the run is still waiting (or ended while waiting). */
  open: boolean;
  /** The approval that ended the wait (`approval_id` equal to the suspend's `wait_id`), when there is one. */
  approval?: ApprovalEvent;
}

export interface Episode {
  id: string;
  /** 1-based, in order of first appearance on the time axis. */
  n: number;
  start: number;
  end: number;
  events: number;
  /** Where the segment ran (host, process, workflow and step ids, replay or recovery), from event attributes. */
  where: Array<[string, string]>;
}

/** A failed invariant pinned to one offending event. */
export interface Pin {
  result: InvariantResult;
  violation: InvariantViolation;
}

interface RowBase {
  key: string;
  depth: number;
  /** For each ancestor level, whether a later sibling follows at that level (draw a vertical guide). */
  guides: boolean[];
  /** Last child of its parent (draw └ rather than ├). */
  last: boolean;
}

export interface EventRow extends RowBase {
  kind: "event";
  event: TrajectoryEvent;
  /** File position (0-based index in `trajectory.events`). */
  position: number;
  category: Category;
  /** Offset from the trajectory start in the current time mode, ms. Undefined when unknown (wall without wall_ms). */
  at: number | undefined;
  /** Offset on the active-time axis (gaps removed), for the waterfall. */
  activeAt: number;
  duration: number | undefined;
  /** Start was not recorded and was estimated from siblings. */
  estimated: boolean;
  episode: string | undefined;
  pins: Pin[];
  hasChildren: boolean;
}

export interface ViolationRow extends RowBase {
  kind: "violation";
  pin: Pin;
  eventKey: string;
}

export interface GapRow extends RowBase {
  kind: "gap";
  gap: Gap;
  at: number | undefined;
  activeAt: number;
}

export interface EpisodeRow extends RowBase {
  kind: "episode";
  episode: Episode;
}

export type TimelineRow = EventRow | ViolationRow | GapRow | EpisodeRow;

export interface TimelineSummary {
  events: number;
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Null when no model call reported a cost. */
  costUsd: number | null;
  errors: number;
  /** Elapsed time, first start to last end, ms. */
  elapsedMs: number;
  /** Elapsed minus suspended time, ms. */
  activeMs: number;
  suspendedMs: number;
}

export interface Timeline {
  rows: TimelineRow[];
  summary: TimelineSummary;
  simulated: boolean;
  /** Whether wall times exist (simulated runs with `viewport.evals.wall_ms`). */
  hasWall: boolean;
  mode: TimeMode;
  episodes: Episode[];
  gaps: Gap[];
  /** Failed invariants with no violation that names an event in this trajectory. */
  unpinned: InvariantResult[];
  /** Length of the active-time axis, ms (at least 1). */
  axisMs: number;
  /** Duplicate events dropped by id. */
  duplicates: number;
  /** Row key of the event at a file position (duplicates map to the first occurrence). */
  keyAt: (position: number) => string | undefined;
}

export interface BuildOptions {
  invariants?: readonly InvariantResult[];
  mode?: TimeMode;
}

/**
 * Where an episode ran: the shared attribute names (core), each with older ad hoc keys as a fallback.
 * Labels are what the episode band shows.
 */
const EPISODE_WHERE: ReadonlyArray<[label: string, keys: readonly string[]]> = [
  ["host", ["host.name", "host", "hostname"]],
  ["pid", ["process.pid", "pid", "process"]],
  ["workflow", ["viewport.durable.workflow_id", "workflow_id"]],
  ["step", ["viewport.durable.step_id", "step_id"]],
  ["recovered", ["viewport.durable.recovery", "recovery", "recovered"]],
];

const parseTime = (iso: unknown): number | undefined => {
  if (typeof iso !== "string") return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
};

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** `episode_id` on the event (core), else in its attributes (older writers). */
export const episodeOf = (e: TrajectoryEvent): string | undefined =>
  str(e.episode_id) ?? str(e.attributes?.[ATTR.episode]);

export const isSimulated = (t: Pick<Trajectory, "attributes">): boolean => t.attributes?.[ATTR.clock] === "simulated";

export const wallMsOf = (e: TrajectoryEvent): number | undefined => num(e.attributes?.[ATTR.wallMs]);

/** Row key of an event: its id, else `#<position>`. */
export const eventKey = (e: TrajectoryEvent, position: number): string =>
  typeof e.id === "string" ? e.id : `#${position}`;

/** Drops repeated event ids, keeping the first. Events without an id are always kept. */
export function dedupeEvents(events: readonly TrajectoryEvent[]): { events: TrajectoryEvent[]; duplicates: number } {
  const seen = new Set<string>();
  const out: TrajectoryEvent[] = [];
  let duplicates = 0;
  for (const e of events) {
    if (typeof e.id === "string") {
      if (seen.has(e.id)) {
        duplicates++;
        continue;
      }
      seen.add(e.id);
    }
    out.push(e);
  }
  return { events: out, duplicates };
}

interface Node {
  key: string;
  position: number;
  event: TrajectoryEvent;
  parent: Node | undefined;
  children: Node[];
  start: number | undefined;
  estimated: boolean;
  episode: string | undefined;
}

const parentKeyOf = (e: TrajectoryEvent): string | undefined => {
  const pid = str(e.parent_id);
  if (pid !== undefined) return pid;
  return e.type === "world_change" || e.type === "world_fault" ? str(e.tool_call_id) : undefined;
};

export function buildTimeline(trajectory: Trajectory, options: BuildOptions = {}): Timeline {
  const simulated = isSimulated(trajectory);
  const raw = Array.isArray(trajectory.events) ? trajectory.events : [];
  const hasWall = raw.some((e) => wallMsOf(e) !== undefined);
  const mode: TimeMode = options.mode === "wall" && hasWall ? "wall" : "virtual";

  // 1. Nodes, keyed by id or position; repeated ids dropped, their positions mapped to the first.
  const nodes: Node[] = [];
  const byKey = new Map<string, Node>();
  const positionKey: Array<string | undefined> = [];
  let duplicates = 0;
  raw.forEach((event, position) => {
    const key = eventKey(event, position);
    const first = byKey.get(key);
    if (first) {
      duplicates++;
      positionKey[position] = first.key;
      return;
    }
    const node: Node = {
      key,
      position,
      event,
      parent: undefined,
      children: [],
      start: parseTime(event.started_at),
      estimated: false,
      episode: episodeOf(event),
    };
    nodes.push(node);
    byKey.set(key, node);
    positionKey[position] = key;
  });
  const keyAt = (position: number): string | undefined =>
    Number.isInteger(position) && position >= 0 ? positionKey[position] : undefined;

  // 2. Parents. Cycles make the event a root.
  for (const n of nodes) {
    const pid = parentKeyOf(n.event);
    const parent = pid !== undefined ? byKey.get(pid) : undefined;
    if (!parent || parent === n) continue;
    let p: Node | undefined = parent;
    let cycle = false;
    while (p) {
      if (p === n) {
        cycle = true;
        break;
      }
      p = p.parent;
    }
    if (!cycle) n.parent = parent;
  }
  const roots: Node[] = [];
  for (const n of nodes) (n.parent ? n.parent.children : roots).push(n);

  // 3. Origin and start estimates for events without `started_at`.
  const known = nodes.map((n) => n.start).filter((t): t is number => t !== undefined);
  const origin = parseTime(trajectory.started_at) ?? (known.length ? Math.min(...known) : 0);
  const sortSiblings = (list: Node[]): void => {
    if (list.every((n) => n.start !== undefined))
      list.sort((a, b) => (a.start as number) - (b.start as number) || a.position - b.position);
    else list.sort((a, b) => a.position - b.position);
  };
  const estimate = (list: Node[], parentStart: number): void => {
    sortSiblings(list);
    let cursor = parentStart;
    for (const n of list) {
      if (n.start === undefined) {
        n.start = cursor;
        n.estimated = true;
      }
      cursor = Math.max(cursor, n.start + (num(n.event.latency_ms) ?? 0));
      estimate(n.children, n.start);
    }
  };
  estimate(roots, origin);
  const startOf = (n: Node): number => n.start as number;

  // 4. Episodes: inherit from the parent, else from the previous event in time order.
  const inTime = [...nodes].sort((a, b) => startOf(a) - startOf(b) || a.position - b.position);
  let prevEpisode: string | undefined;
  for (const n of inTime) {
    if (n.episode === undefined) {
      let p = n.parent;
      while (p && p.episode === undefined) p = p.parent;
      n.episode = p?.episode ?? prevEpisode;
    }
    prevEpisode = n.episode ?? prevEpisode;
  }
  const episodeMap = new Map<string, Episode>();
  for (const n of inTime) {
    if (n.episode === undefined) continue;
    const s = startOf(n) - origin;
    const end = s + (num(n.event.latency_ms) ?? 0);
    let ep = episodeMap.get(n.episode);
    if (!ep) {
      ep = { id: n.episode, n: episodeMap.size + 1, start: s, end, events: 0, where: [] };
      episodeMap.set(n.episode, ep);
    }
    ep.events++;
    ep.end = Math.max(ep.end, end);
    const attrs = n.event.attributes ?? {};
    for (const [label, keys] of EPISODE_WHERE) {
      if (ep.where.some(([w]) => w === label)) continue;
      const v = keys
        .map((k) => attrs[k])
        .find((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean");
      if (v === undefined || v === false) continue;
      // A recovery flag reads as a word, not "true".
      ep.where.push([label, label === "recovered" && v === true ? "yes" : String(v)]);
    }
  }
  const episodes = [...episodeMap.values()];

  // 5. Gaps: a suspend pairs with the first later resume with the same wait_id (else the next unpaired resume).
  let lastEnd = 0;
  for (const n of nodes) lastEnd = Math.max(lastEnd, startOf(n) - origin + (num(n.event.latency_ms) ?? 0));
  const gaps: Gap[] = [];
  const mergedResumes = new Set<Node>();
  const decisionFor = (wait: string): ApprovalEvent | undefined => {
    let found: ApprovalEvent | undefined;
    for (const n of inTime) {
      const e = n.event as ApprovalEvent;
      if (e.type === "approval" && e.approval_id === wait && e.status !== undefined && e.status !== "pending")
        found = e;
    }
    return found;
  };
  inTime.forEach((n, i) => {
    if (n.event.type !== "suspend") return;
    const wait = str(n.event.wait_id);
    let resume: Node | undefined;
    for (let j = i + 1; j < inTime.length; j++) {
      const m = inTime[j] as Node;
      if (m.event.type !== "resume" || mergedResumes.has(m)) continue;
      const mw = str(m.event.wait_id);
      if (wait === undefined || mw === undefined || mw === wait) {
        resume = m;
        break;
      }
    }
    const start = startOf(n) - origin;
    let end = resume ? startOf(resume) - origin : Math.max(start, lastEnd);
    // A resume without a usable start still carries how long the run waited.
    const waited = resume ? num(resume.event.waited_ms) : undefined;
    if (resume?.estimated && waited !== undefined) end = start + waited;
    if (resume) mergedResumes.add(resume);
    const gap: Gap = {
      key: n.key,
      suspend: n.event as SuspendEvent,
      start,
      end,
      duration: Math.max(0, end - start),
      open: !resume,
    };
    if (resume) gap.resume = resume.event as ResumeEvent;
    // Who decided lives on the approval event, not the resume: the last decided approval for this wait.
    const decided = wait === undefined ? undefined : decisionFor(wait);
    if (decided) gap.approval = decided;
    gaps.push(gap);
  });
  const suspendedMs = gaps.reduce((s, g) => s + g.duration, 0);
  /** Elapsed offset to active offset: subtract the suspended time before `t`. */
  const toActive = (t: number): number => {
    let removed = 0;
    for (const g of gaps) {
      if (t >= g.end) removed += g.duration;
      else if (t > g.start) removed += t - g.start;
    }
    return t - removed;
  };

  // 6. Pins: each violation of a failed invariant under its event.
  const pinned = new Map<string, Pin[]>();
  const unpinned: InvariantResult[] = [];
  for (const result of options.invariants ?? []) {
    if (result.passed) continue;
    let placed = 0;
    for (const violation of Array.isArray(result.violations) ? result.violations : []) {
      const key = keyAt(violation.event);
      if (key === undefined) continue;
      const list = pinned.get(key) ?? [];
      list.push({ result, violation });
      pinned.set(key, list);
      placed++;
    }
    if (placed === 0) unpinned.push(result);
  }

  // 7. Flatten depth-first into rows with tree guides, episode bands and gap rows.
  const rows: TimelineRow[] = [];
  const atOf = (n: Node): number | undefined => (mode === "wall" ? wallMsOf(n.event) : startOf(n) - origin);
  let currentEpisode: string | undefined;
  const bandFor = (episode: string | undefined): void => {
    if (episodes.length === 0 || episode === undefined || episode === currentEpisode) return;
    currentEpisode = episode;
    const ep = episodeMap.get(episode);
    if (ep)
      rows.push({
        kind: "episode",
        key: `episode:${ep.id}:${rows.length}`,
        depth: 0,
        guides: [],
        last: true,
        episode: ep,
      });
  };

  const visit = (n: Node, depth: number, guides: boolean[], last: boolean): void => {
    bandFor(n.episode);
    const elapsed = startOf(n) - origin;
    if (n.event.type === "suspend") {
      const gap = gaps.find((g) => g.key === n.key) as Gap;
      rows.push({
        kind: "gap",
        key: `gap:${n.key}`,
        depth,
        guides,
        last,
        gap,
        at: atOf(n),
        activeAt: toActive(elapsed),
      });
      return;
    }
    const pins = pinned.get(n.key) ?? [];
    const children = n.children.filter((c) => !mergedResumes.has(c));
    rows.push({
      kind: "event",
      key: n.key,
      depth,
      guides,
      last,
      event: n.event,
      position: n.position,
      category: categoryOf(n.event.type),
      at: atOf(n),
      activeAt: toActive(elapsed),
      duration: num(n.event.latency_ms),
      estimated: n.estimated,
      episode: n.episode,
      pins,
      hasChildren: children.length > 0 || pins.length > 0,
    });
    // Roots draw no connector, so their children start with no guide columns.
    const childGuides = depth === 0 ? [] : [...guides, !last];
    const total = children.length + pins.length;
    children.forEach((c, i) => visit(c, depth + 1, childGuides, i === total - 1));
    pins.forEach((pin, i) => {
      rows.push({
        kind: "violation",
        key: `violation:${n.key}:${pin.result.name}:${i}`,
        depth: depth + 1,
        guides: childGuides,
        last: children.length + i === total - 1,
        pin,
        eventKey: n.key,
      });
    });
  };
  const visibleRoots = roots.filter((r) => !mergedResumes.has(r));
  visibleRoots.forEach((r, i) => visit(r, 0, [], i === visibleRoots.length - 1));

  // 8. Summary.
  let modelCalls = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cost: number | null = null;
  let errors = 0;
  for (const { event: e } of nodes) {
    if (e.type === "model_call") {
      modelCalls++;
      const u = (e as ModelCallEvent).usage;
      inputTokens += num(u?.input_tokens) ?? 0;
      outputTokens += num(u?.output_tokens) ?? 0;
      const c = num(u?.cost_usd);
      if (c !== undefined) cost = (cost ?? 0) + c;
    } else if (e.type === "tool_call") toolCalls++;
    if (e.error) errors++;
  }
  const elapsedMs = Math.max(num(trajectory.latency_ms) ?? 0, lastEnd);
  const activeMs = Math.max(0, elapsedMs - suspendedMs);

  return {
    rows,
    summary: {
      events: nodes.length,
      modelCalls,
      toolCalls,
      inputTokens,
      outputTokens,
      costUsd: cost,
      errors,
      elapsedMs,
      activeMs,
      suspendedMs,
    },
    simulated,
    hasWall,
    mode,
    episodes,
    gaps,
    unpinned,
    axisMs: Math.max(1, activeMs),
    duplicates,
    keyAt,
  };
}

/** Keys of an event's ancestors (nearest first), to open collapsed parents before focusing it. */
export function ancestorsOf(trajectory: Trajectory, key: string): string[] {
  const parent = new Map<string, string | undefined>();
  (trajectory.events ?? []).forEach((e, i) => {
    const k = eventKey(e, i);
    if (!parent.has(k)) parent.set(k, parentKeyOf(e));
  });
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = parent.get(key);
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = parent.get(cur);
  }
  return out;
}
