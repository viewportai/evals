/**
 * Case spec v1 (`evals/case/v1`) as TypeScript types. Wire keys are snake_case (a case written
 * inline in TypeScript is still the same document). The JSON Schema in spec/schemas/evals/case/v1.json is the
 * published contract; `validateCaseFile` enforces it with better messages, and a test keeps the two in sync.
 */
import type { Matcher, Range } from "@viewportai/core";
import type { InvariantsExpect } from "../invariants/types.js";

export type Names = string[];

/** One vocabulary for tools, agents, skills, handoffs and approvals. */
export interface SequenceExpect {
  called?: Names;
  not_called?: Names;
  in_order?: Names;
  /** `null` is the `~` placeholder filled by `--accept`. */
  exactly?: Names | null;
  unordered?: Names;
  only?: Names;
  first?: string;
  last?: string;
  count?: Range;
  counts?: Record<string, Range>;
}

/** `false`: must not fail. `true`: must fail. `{ type, message }`: must fail this way (each a Matcher). */
export type ErrorExpect = boolean | { type?: Matcher; message?: Matcher };

export type Which = "any" | "all" | "first" | "last" | number;

export interface ToolCallExpect {
  tool_name: string;
  args?: Matcher;
  result?: Matcher;
  error?: ErrorExpect;
  which?: Which;
  count?: Range;
  agent?: string;
}

export interface ToolsExpect extends SequenceExpect {
  no_errors?: boolean;
  calls?: ToolCallExpect[];
}

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface ApprovalsExpect extends SequenceExpect {
  status?: Record<string, ApprovalStatus>;
  before_side_effect?: boolean;
}

/** Every policy outcome's final status (`allowed`: a policy allowed it with no human). */
export type GatedStatus = "allowed" | "approved" | "denied" | "expired" | "cancelled" | "pending";

/** `gated`: every policy outcome (allow, ask, deny), keyed by tool. `approvals` is the human (`ask`) subset. */
export interface GatedExpect extends SequenceExpect {
  status?: Record<string, GatedStatus>;
  decision?: Record<string, "allow" | "ask" | "deny">;
}

export interface SkillsExpect extends SequenceExpect {
  tokens?: number;
}

export interface AgentsExpect extends SequenceExpect {
  within?: Record<string, Expect>;
}

export interface EventExpect {
  type: string;
  where?: Matcher;
  count?: Range;
}

export type BudgetKey = "tokens" | "input_tokens" | "output_tokens" | "cost_usd" | "latency_ms";
/** Each number means at most N; `null` is a placeholder. */
export type BudgetExpect = Partial<Record<BudgetKey, number | null>>;

/** `expect.world.<name>`: assertions on a declared world's end state (DESIGN 20.1, 20.10 item 7). */
export interface WorldExpect {
  /** A Matcher over the whole end state. */
  state?: Matcher;
  /** Exactly these paths changed (`$.refunds['R-1001']`); compared as a sorted set. */
  changed?: string[];
  /** Every change is at or under one of these path patterns (`*` matches any one key or index). */
  only_changed?: string[];
  /** Nothing changed at, under or above these path patterns. Unions with the suite's, like `not_called`. */
  not_changed?: string[];
}

/** A plugin name, or `{ name: options }`. */
export type UseItem = string | Record<string, unknown>;

/** `when:` expectations that apply only for matching models (the model qualification matrix). */
export interface WhenExpect {
  /** A model name or glob (`claude-haiku-*`), or a list of them. */
  model: string | string[];
  /** Added for matching models (no `error`, `world` or nested `when`). Assertions are named `when[<i>].<name>`. */
  expect: Omit<Expect, "error" | "world" | "when">;
}

export interface Expect {
  /** Expectations for matching models: the run's model (`run --model`, `models:`), else `viewport.evals.model`. */
  when?: WhenExpect[];
  tools?: Names | ToolsExpect;
  model_calls?: Range | null;
  budget?: BudgetExpect;
  output?: Matcher | Matcher[];
  error?: ErrorExpect;
  /** Human approvals (`decision: ask`), once per approval. */
  approvals?: Names | ApprovalsExpect;
  /** Every policy outcome (each approval event). */
  gated?: Names | GatedExpect;
  skills?: Names | SkillsExpect;
  agents?: Names | AgentsExpect;
  handoffs?: Names | SequenceExpect;
  events?: EventExpect[];
  /** Rules over the whole run (`invariant/v1`, shared with HITL), or `{ file }` references to policy files. */
  invariants?: InvariantsExpect;
  /** End-state assertions per declared world, keyed by the name under `world:`. */
  world?: Record<string, WorldExpect>;
  /** Compare with the baseline (the fixture's imported trajectory) through a TrajectoryDiff. */
  baseline?: BaselineExpect;
  use?: UseItem[];
}

/** `expect.baseline`: assertions on the TrajectoryDiff against the imported trajectory (DESIGN 20.3). */
export interface BaselineExpect {
  /** The tool sequence and every call's arguments equal the baseline's. */
  tools?: "same";
  /** A Matcher over this run's output. */
  output?: Matcher;
  /** At most this much more than the baseline: a percentage (`"20%"`) or US dollars. */
  cost_usd?: { max_increase: number | `${number}%` };
}

/** `replay:` serve tool calls from the recorded (imported) trajectory, and let chosen hosts through strict replay. */
export interface ReplayToolsSpec {
  /** Serve tool results from the fixture's imported trajectory. */
  tools?: "recorded";
  /** A call the recording never made. Default `error` (`evals.replay_tool_miss`). */
  on_miss?: "error" | "world" | "live";
  /** Hosts this case may reach in strict replay (its own tool services), on top of the config's `allowHosts`. */
  allow_hosts?: string[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** One episode of `input.script`: exactly one key. */
export type ScriptStep =
  | { user: string }
  | {
      approval: {
        status: "approved" | "denied" | "expired" | "cancelled";
        approval_id?: string;
        tool_name?: string;
        by?: string;
        reason?: string;
        /** Approve with edits (HITL's `Review.edited_args`): the arguments the human approved. Needs `approved`. */
        edited_args?: Record<string, unknown>;
      };
    }
  | { event: { type: string; [key: string]: unknown } }
  | { advance: string };

export type CaseInputSpec =
  | string
  | {
      prompt?: string;
      turns?: string[];
      /** Episodes in order; mutually exclusive with prompt and turns. */
      script?: ScriptStep[];
      messages?: ChatMessage[];
      context?: Record<string, unknown>;
    };

/** `clock:` run on simulated time, a fresh clock per run. */
export interface CaseClock {
  /** ISO 8601 instant, such as 2026-11-25T09:00:00Z. */
  start: string;
  /** Default 30d. */
  max_simulated?: string;
}

/** `world.<name>`: a fresh instance of a registered world for every run. */
export interface WorldDecl {
  /** The registered world (config `worlds`, or a pack: crm, calendar, payments, inbox). Default: the name. */
  use?: string;
  /** Deep-merged over the world's default state. */
  seed?: Record<string, unknown>;
}

export interface CaseOptions {
  tags?: string[];
  agent?: string;
  skip?: boolean | string;
  xfail?: boolean | string;
  runs?: number;
  pass_threshold?: number;
  min_passes?: number;
  parallel_runs?: boolean;
  retries?: number;
  timeout_ms?: number;
  /** Run on simulated time: a fresh clock per run; `advance` steps move it. timeout_ms stays on wall time. */
  clock?: CaseClock;
  allow_empty?: boolean;
  /** Serve tool calls from the fixture's imported trajectory. */
  replay?: ReplayToolsSpec;
}

export interface Case extends CaseOptions {
  $schema?: string;
  id: string;
  description?: string;
  input: CaseInputSpec;
  fixture?: string;
  /** Simulated worlds for this case; agents get the instances as `input.worlds`. */
  world?: Record<string, WorldDecl>;
  expect?: Expect;
}

export interface CaseDefaults extends CaseOptions {
  world?: Record<string, WorldDecl>;
  expect?: Expect;
}

/** An authored case before ids are filled (a single-case file may omit `id`). */
export type CaseDocument = Omit<Case, "id"> & { id?: string };

export interface SuiteDocument {
  $schema?: string;
  defaults?: CaseDefaults;
  cases: Case[];
}
