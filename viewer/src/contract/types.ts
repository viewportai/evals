/**
 * The results directory contract (evals/DESIGN.md 20.7 and 20.10, console/DESIGN.md 7.1 and 7.2) as TypeScript,
 * hand-written from the evals repo's JSON Schemas: spec/schemas/evals/{run,index,verdict,report,world,invariants,
 * trajectory_diff}/v1.json (evals be508bc and later). This is the only module that declares contract shapes; when
 * the evals package ships generated types, re-export them here and keep the names.
 *
 * Readers ignore unknown fields (7.1), so every shape is open (`[key: string]: unknown` where it matters).
 */

/** Schema paths the viewer reads, and the newest major it understands for each. */
export const SCHEMAS = {
  run: { path: "evals/run", major: 1 },
  report: { path: "evals/report", major: 1 },
  verdict: { path: "evals/verdict", major: 1 },
  index: { path: "evals/index", major: 1 },
  world: { path: "evals/world", major: 1 },
  invariants: { path: "evals/invariants", major: 1 },
  diff: { path: "evals/trajectory_diff", major: 1 },
  trajectory: { path: "trajectory", major: 1 },
} as const;

export type SchemaKind = keyof typeof SCHEMAS;

export const schemaUrl = (kind: SchemaKind, major: number = SCHEMAS[kind].major): string =>
  `https://getviewport.com/schemas/${SCHEMAS[kind].path}/v${major}.json`;

// ---------------------------------------------------------------------------------------------------------------
// Shared pieces

export type VerdictStatus = "pass" | "fail" | "error" | "skip" | "xfail" | "xpass";
export type Mode = "auto" | "replay" | "record" | "rescore" | "live";
/** run.json and runs index: `running` turns on polling. Unknown values render as text. */
export type RunStatus = "running" | "passed" | "failed" | "interrupted";
/** Cases index: `running` until the verdict is written, `incomplete` when the run ended first. */
export type CaseStatus = VerdictStatus | "running" | "incomplete";
/** Attempts index. */
export type AttemptStatus = "running" | "passed" | "failed" | "incomplete";
export type Language = "typescript" | "python";

/** Any status string the writer may add later still renders (as neutral text). */
type Open<T extends string> = T | (string & {});

export interface Counts {
  pass: number;
  fail: number;
  error: number;
  skip: number;
  xfail: number;
  xpass: number;
}

export interface GitInfo {
  sha: string;
  /** Absent on a detached HEAD. */
  branch?: string;
  dirty?: boolean;
}

export interface ErrorInfo {
  type: string;
  message: string;
}

// ---------------------------------------------------------------------------------------------------------------
// evals/run/v1 (<run>/run.json)

export interface RunFile {
  $schema?: string;
  id: string;
  status: Open<RunStatus>;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  mode: Mode;
  ci?: boolean;
  tool: { package: string; version: string; language: Open<Language> };
  git?: GitInfo;
  config?: { file?: string; sha256: string };
  tenant?: string;
  /** Cases selected for this run. */
  cases: number;
  /** Verdicts so far: zeros while running. */
  counts: Counts;
  ok?: boolean;
  recorded?: number;
  /** report.json, relative to run.json. */
  report?: string;
  /** The run's case index, relative to run.json. */
  cases_index?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// evals/index/v1: { $schema, kind, items } in three kinds

/** One row of <results>/index.json (kind runs). Paths are relative to the index file. */
export interface RunSummary {
  id: string;
  /** `<run_id>/run.json`. */
  path: string;
  /** `<run_id>/index.json`: the run's cases. */
  index?: string;
  status: Open<RunStatus>;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  mode: Mode;
  language: Open<Language>;
  cases?: number;
  counts: Counts;
  ok?: boolean;
  git?: GitInfo;
  tenant?: string;
}

export interface RunsIndex {
  $schema?: string;
  kind: "runs";
  /** 0 for index.json, k for index-<k>.json. */
  page: number;
  pages: number;
  items: RunSummary[];
  /** The next older page, absent on the last. */
  next?: string;
  /** The next newer page, absent on index.json. */
  prev?: string;
}

/** One row of <run>/index.json (kind cases). Paths are relative to that index. */
export interface CaseSummary {
  id: string;
  file?: string;
  /** `cases/<case dir>`: the id when it is a safe segment, else a sanitized id plus a hash. */
  dir: string;
  /** `cases/<dir>/verdict.json`, present when the case is done. */
  verdict?: string;
  /** `cases/<dir>/index.json`: the attempts. */
  attempts?: string;
  status: Open<CaseStatus>;
  tags?: string[];
  passes?: number;
  required?: number;
  total?: number;
  duration_ms?: number;
}

export interface CasesIndex {
  $schema?: string;
  kind: "cases";
  run: string;
  items: CaseSummary[];
}

/** One row of <run>/cases/<dir>/index.json (kind attempts). File names are relative to that index. */
export interface AttemptSummary {
  /** 1-based; the verdict's `runs[n - 1]`. */
  n: number;
  status: Open<AttemptStatus>;
  retries?: number;
  latency_ms?: number;
  trajectory: string;
  world?: string;
  invariants?: string;
  diff?: string;
}

export interface AttemptsIndex {
  $schema?: string;
  kind: "attempts";
  run: string;
  case: string;
  items: AttemptSummary[];
}

// ---------------------------------------------------------------------------------------------------------------
// evals/verdict/v1 (spec/schemas/evals/verdict/v1.json; no timing fields) and evals/report/v1

export interface Assertion {
  name: string;
  passed: boolean;
  message: string;
  expected?: unknown;
  actual?: unknown;
  score?: number;
}

export interface VerdictRun {
  passed: boolean;
  retries?: number;
  recorded?: boolean;
  assertions: Assertion[];
  stats?: { tools?: string[]; model_calls?: number; tokens?: number; cost_usd?: number | null; latency_ms?: number };
}

export interface Verdict {
  $schema?: string;
  id: string;
  file?: string;
  description?: string;
  tags?: string[];
  status: VerdictStatus;
  mode?: Mode;
  passes: number;
  required: number;
  total: number;
  error?: { code: string; message: string };
  reason?: string;
  runs: VerdictRun[];
}

export interface Report {
  $schema?: string;
  mode: Mode;
  counts: Counts;
  ok: boolean;
  recorded?: number;
  verdicts: Verdict[];
  duration_ms?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Event references. Result files point at events by position: a 0-based index into the attempt trajectory's
// events, in file order (line index + 2 of attempt-<n>.trajectory.jsonl, after the header). Never by id.

export type EventPosition = number;

// ---------------------------------------------------------------------------------------------------------------
// evals/world/v1

export interface WorldChange {
  op: "add" | "remove" | "replace";
  /** Core JSONPath subset relative to the world, starting with `$`: `$.refunds['R-1002']`. */
  path: string;
  before?: unknown;
  after?: unknown;
  /** The world_change event that carries this change. */
  event: EventPosition;
  /** The tool_call event that caused it, when recorded. */
  tool_call?: EventPosition;
}

export interface WorldFault {
  event: EventPosition;
  tool_name: string;
  error: ErrorInfo;
  tool_call?: EventPosition;
}

export interface WorldState {
  before?: unknown;
  after?: unknown;
  changes: WorldChange[];
  faults?: WorldFault[];
}

export interface WorldFile {
  $schema?: string;
  /** Per world name, in code point order. */
  worlds: Record<string, WorldState>;
}

// ---------------------------------------------------------------------------------------------------------------
// evals/invariants/v1

export interface InvariantViolation {
  /** The offending event. */
  event: EventPosition;
  message: string;
  turn?: number;
  step?: number;
}

export interface InvariantResult {
  name: string;
  passed: boolean;
  /** The `invariants.<name>` assertion message. */
  message: string;
  /** In event order. Empty when the invariant held. */
  violations: InvariantViolation[];
}

export interface InvariantsFile {
  $schema?: string;
  /** In declaration order. */
  results: InvariantResult[];
}

// ---------------------------------------------------------------------------------------------------------------
// evals/trajectory_diff/v1

export type DiffStepOp = "same" | "changed" | "added" | "removed";

export interface ArgChange {
  op: "add" | "remove" | "replace";
  /** Core JSONPath subset relative to the args. */
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface DiffStep {
  op: DiffStepOp;
  tool: string;
  /** The baseline's tool_call event; absent for added. */
  baseline?: EventPosition;
  /** The baseline call's args, for same, changed and removed steps (optional; older writers omit it). */
  baseline_args?: unknown;
  /** This attempt's tool_call event; absent for removed. */
  candidate?: EventPosition;
  /** changed: argument differences. */
  args?: ArgChange[];
}

export interface NumberDelta {
  baseline: number | null;
  candidate: number | null;
  /** candidate - baseline; null when either side is unknown. */
  delta?: number | null;
}

export interface DiffViolation {
  invariant: string;
  event: EventPosition;
  message: string;
}

export interface TrajectoryDiffFile {
  $schema?: string;
  /**
   * `source`: `fixture`, `report`, a fixture path, or `imported:<vendor>:<id>` for a production trace.
   * `trajectory`: the baseline's id.
   */
  baseline?: { source?: string; trajectory?: string };
  steps: DiffStep[];
  output?: { same: boolean; baseline?: unknown; candidate?: unknown };
  deltas: {
    model_calls?: NumberDelta;
    tokens?: NumberDelta;
    cost_usd?: NumberDelta;
    latency_ms?: NumberDelta;
  };
  /** Invariant violations in this attempt that the baseline did not have. */
  violations?: DiffViolation[];
}

// ---------------------------------------------------------------------------------------------------------------
// trajectory/v1 (FOUNDATIONS 2.3)

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  cost_usd?: number | null;
}

/** Fields every event may carry. Unknown event types keep this shape and render as a generic row. */
export interface EventBase {
  type: string;
  id?: string;
  parent_id?: string;
  turn?: number;
  step?: number;
  started_at?: string;
  latency_ms?: number;
  attributes?: Record<string, unknown>;
  error?: ErrorInfo | null;
  tenant?: string;
  /** The episode of a long-horizon run (core trajectory/v1). */
  episode_id?: string;
  [key: string]: unknown;
}

export interface AgentEvent extends EventBase {
  type: "agent";
  name: string;
  output?: unknown;
}

export interface ModelCallEvent extends EventBase {
  type: "model_call";
  model?: string;
  provider?: string;
  usage?: Usage;
  finish_reason?: string;
  input_messages?: unknown;
  output_messages?: unknown;
}

export interface ToolCallEvent extends EventBase {
  type: "tool_call";
  call_id?: string;
  tool_name: string;
  args?: unknown;
  result?: unknown;
}

export interface ApprovalEvent extends EventBase {
  type: "approval";
  approval_id?: string;
  tool_call_id?: string;
  call_id?: string;
  tool_name?: string;
  decision?: string;
  status?: string;
  decided_by?: string;
  reason?: string;
}

export interface SkillLoadEvent extends EventBase {
  type: "skill_load";
  skill: string;
  tools?: string[];
  tokens?: number;
  via?: string;
  status?: string;
  hash?: string;
}

export interface WorldChangeEvent extends EventBase {
  type: "world_change";
  world: string;
  tool_call_id?: string;
  /** In the trajectory a change carries no event positions; the world file adds them. */
  changes: Array<Omit<WorldChange, "event" | "tool_call">>;
}

export interface MessageEvent extends EventBase {
  type: "message";
  role: string;
  content: unknown;
}

export interface HandoffEvent extends EventBase {
  type: "handoff";
  from_agent?: string;
  to_agent?: string;
}

/** The run stops to wait (approval, timer, input). The resume with the same `wait_id` ends the wait (core trajectory/v1). */
export interface SuspendEvent extends EventBase {
  type: "suspend";
  /** Pairs the suspend with its resume: the approval id, timer id or input request id. */
  wait_id: string;
  /** approval, timer, input, or a host-defined kind. */
  wait_for?: string;
  reason?: string;
  /** When a timer wait ends. */
  until?: string;
}

export interface ResumeEvent extends EventBase {
  type: "resume";
  wait_id: string;
  reason?: string;
  /** How long the run waited. */
  waited_ms?: number;
}

export type KnownEvent =
  | AgentEvent
  | ModelCallEvent
  | ToolCallEvent
  | ApprovalEvent
  | SkillLoadEvent
  | WorldChangeEvent
  | MessageEvent
  | HandoffEvent
  | SuspendEvent
  | ResumeEvent;

export type TrajectoryEvent = EventBase;

export interface Trajectory {
  $schema?: string;
  id?: string;
  started_at?: string;
  latency_ms?: number;
  input?: unknown;
  output?: unknown;
  error?: ErrorInfo | null;
  attributes?: Record<string, unknown>;
  tenant?: string;
  events: TrajectoryEvent[];
}

/** Trajectory attributes and event attributes the viewer reads (evals/DESIGN.md 20.7). */
export const ATTR = {
  clock: "viewport.evals.clock",
  wallMs: "viewport.evals.wall_ms",
  episode: "episode_id",
} as const;
