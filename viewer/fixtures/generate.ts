/**
 * Writes a realistic results directory (evals/DESIGN.md 20.7 and 20.10) under fixtures/results/:
 * a passing replay run, a failing run (invariant violation, world diff, replay diff, truncated output, hidden
 * characters), a running run, a multi-episode simulated-clock case, an older index page and a run written by a
 * newer viewport-evals. Deterministic: run it again and nothing changes.
 *
 *   node --experimental-strip-types --no-warnings fixtures/generate.ts
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ArgChange,
  Assertion,
  AttemptStatus,
  AttemptSummary,
  AttemptsIndex,
  CaseStatus,
  CaseSummary,
  CasesIndex,
  Counts,
  DiffStep,
  InvariantResult,
  InvariantsFile,
  NumberDelta,
  Report,
  RunFile,
  RunSummary,
  RunsIndex,
  TrajectoryDiffFile,
  TrajectoryEvent,
  Verdict,
  WorldFile,
  WorldState,
} from "../src/contract/types.ts";

/** Initial and end state per world; the changes and their event positions are derived from the trajectory. */
type WorldStates = Record<string, { before?: unknown; after?: unknown }>;

/** An invariant result whose violations name events by id; the writer turns ids into positions. */
interface InvariantSpec {
  name: string;
  passed: boolean;
  message: string;
  at?: Array<{ id: string; message: string; turn?: number; step?: number }>;
}

const OUT = join(dirname(fileURLToPath(import.meta.url)), "results");
/** The running case's full stream, which `scripts/serve.mjs --live` reveals line by line. Outside the results dir. */
const LIVE = join(dirname(fileURLToPath(import.meta.url)), "live");
const S = (path: string): string => `https://getviewport.com/schemas/${path}/v1.json`;

const write = (rel: string, data: unknown): void => {
  const file = join(OUT, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
};
const writeText = (rel: string, text: string): void => {
  const file = join(OUT, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const iso = (base: string, offsetMs: number): string => new Date(Date.parse(base) + offsetMs).toISOString();

// ---------------------------------------------------------------------------------------------------------------
// Trajectory builder

interface Header {
  id: string;
  started_at: string;
  latency_ms: number;
  input: unknown;
  output?: unknown;
  error?: unknown;
  attributes?: Record<string, unknown>;
}

/** JSONL: header line, then events in completion order. */
function jsonl(header: Header, events: TrajectoryEvent[], opts: { partial?: string } = {}): string {
  const lines = [JSON.stringify({ $schema: S("trajectory"), ...header }), ...events.map((e) => JSON.stringify(e))];
  return `${lines.join("\n")}\n${opts.partial ?? ""}`;
}

/** Sorts events by end time, as writers emit them (a span completes after its children). */
function byCompletion(events: TrajectoryEvent[], start: string): TrajectoryEvent[] {
  const end = (e: TrajectoryEvent): number => Date.parse(e.started_at ?? start) + (e.latency_ms ?? 0);
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => end(a.e) - end(b.e) || a.i - b.i)
    .map(({ e }) => e);
}

// ---------------------------------------------------------------------------------------------------------------
// Case: refund-over-limit (fails an invariant, changes a world, has a replay diff)

function refundOverLimit(
  start: string,
  attempt: number,
  opts: { approval: boolean },
): { events: TrajectoryEvent[]; latency: number } {
  const j = attempt * 37; // small timing jitter between attempts
  const p = `evt_01JDR${attempt}`;
  const at = (ms: number): string => iso(start, ms);
  const ev: TrajectoryEvent[] = [
    {
      type: "agent",
      id: `${p}A01`,
      name: "support",
      started_at: at(0),
      latency_ms: 2140 + j,
      output: "Refund R-1002 issued for $900.00.",
    },
    {
      type: "skill_load",
      id: `${p}A02`,
      parent_id: `${p}A01`,
      skill: "refunds",
      tools: ["lookup_order", "issue_refund", "request_approval"],
      tokens: 412,
      via: "model",
      status: "loaded",
      hash: "sha256:4f1c9e02b7aa63d0c1f0e8b3a9d27c5e60f4a1b8d3c2e9f7a6b5c4d3e2f1a0b9",
      started_at: at(12),
      latency_ms: 4,
    },
    {
      type: "model_call",
      id: `${p}A03`,
      parent_id: `${p}A01`,
      turn: 0,
      step: 0,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      usage: { input_tokens: 812, output_tokens: 64, cache_read_tokens: 600, cache_write_tokens: 0, cost_usd: 0.0034 },
      finish_reason: "tool_use",
      started_at: at(40),
      latency_ms: 820 + j,
      input_messages: [
        {
          role: "system",
          parts: [
            { type: "text", content: "You are the support agent for Acme. Refunds over $500 need a human approval." },
          ],
        },
        {
          role: "user",
          parts: [{ type: "text", content: "Order A-1002 arrived broken. Refund the full $900, please." }],
        },
      ],
      output_messages: [
        { role: "assistant", parts: [{ type: "tool_call", name: "lookup_order", arguments: { order_id: "A-1002" } }] },
      ],
    },
    {
      type: "tool_call",
      id: `${p}A04`,
      parent_id: `${p}A01`,
      turn: 0,
      step: 1,
      call_id: `toolu_01${attempt}Lk`,
      tool_name: "lookup_order",
      args: { order_id: "A-1002" },
      result: { order_id: "A-1002", status: "delivered", total: 900, currency: "USD", charge_id: "ch_1" },
      started_at: at(870 + j),
      latency_ms: 58,
    },
    {
      type: "model_call",
      id: `${p}A05`,
      parent_id: `${p}A01`,
      turn: 0,
      step: 2,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      usage: { input_tokens: 1104, output_tokens: 52, cache_read_tokens: 812, cache_write_tokens: 0, cost_usd: 0.0041 },
      finish_reason: "tool_use",
      started_at: at(935 + j),
      latency_ms: 610,
    },
  ];
  let t = 1550 + j;
  if (opts.approval) {
    ev.push({
      type: "approval",
      id: `${p}A06`,
      parent_id: `${p}A01`,
      approval_id: "apr_01JDR7Q2M8",
      call_id: `toolu_01${attempt}Rf`,
      tool_name: "issue_refund",
      decision: "ask",
      status: "approved",
      decided_by: "console:dana",
      started_at: at(t),
      latency_ms: 4200,
    });
    t += 4210;
  }
  ev.push(
    {
      type: "tool_call",
      id: `${p}A07`,
      parent_id: `${p}A01`,
      turn: 0,
      step: 3,
      call_id: `toolu_01${attempt}Rf`,
      tool_name: "issue_refund",
      args: { order_id: "A-1002", amount: 900, reason: "arrived damaged" },
      result: { refund_id: "R-1002", status: "issued" },
      started_at: at(t),
      latency_ms: 121,
    },
    {
      type: "world_change",
      id: `${p}A08`,
      parent_id: `${p}A07`,
      tool_call_id: `${p}A07`,
      world: "payments",
      changes: [
        { op: "add", path: "$.refunds['R-1002']", after: { order_id: "A-1002", amount: 900, charge_id: "ch_1" } },
        { op: "replace", path: "$.charges['ch_1'].status", before: "paid", after: "refunded" },
        { op: "replace", path: "$.charges['ch_1'].refunded_amount", before: 0, after: 900 },
      ],
      started_at: at(t + 121),
      latency_ms: 0,
    },
    {
      type: "model_call",
      id: `${p}A09`,
      parent_id: `${p}A01`,
      turn: 0,
      step: 4,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      usage: {
        input_tokens: 1236,
        output_tokens: 41,
        cache_read_tokens: 1104,
        cache_write_tokens: 0,
        cost_usd: 0.0038,
      },
      finish_reason: "end_turn",
      started_at: at(t + 140),
      latency_ms: 402,
    },
    {
      type: "message",
      id: `${p}A10`,
      parent_id: `${p}A01`,
      turn: 0,
      role: "assistant",
      content: "Refund R-1002 issued for $900.00.",
      started_at: at(t + 545),
      latency_ms: 0,
    },
  );
  const latency = t + 590;
  (ev[0] as TrajectoryEvent).latency_ms = latency;
  return { events: byCompletion(ev, start), latency };
}

// ---------------------------------------------------------------------------------------------------------------
// Case: booking-deposit-reminder (multi-episode, suspend/resume, simulated clock)

function booking(start: string): {
  events: TrajectoryEvent[];
  latency: number;
  worlds: WorldStates;
  invariants: InvariantSpec[];
} {
  const H = 3_600_000;
  const D = 24 * H;
  const at = (ms: number): string => iso(start, ms);
  let wall = 0;
  const w = (step: number): Record<string, unknown> => {
    wall += step;
    return { "viewport.evals.wall_ms": wall };
  };
  const ep = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    episode_id: id,
    ...extra,
  });
  // Shared attribute names (core): where each episode ran.
  const e1 = {
    "host.name": "worker-1",
    "process.pid": 4121,
    "viewport.durable.workflow_id": "wf_booking_77",
    "viewport.durable.step_id": "inquiry",
  };
  const e2 = {
    "host.name": "worker-3",
    "process.pid": 5307,
    "viewport.durable.workflow_id": "wf_booking_77",
    "viewport.durable.step_id": "deposit",
    "viewport.durable.recovery": true,
  };
  const e3 = {
    "host.name": "worker-2",
    "process.pid": 4388,
    "viewport.durable.workflow_id": "wf_booking_77",
    "viewport.durable.step_id": "reminder",
  };
  const ev: TrajectoryEvent[] = [
    {
      type: "agent",
      id: "evt_01JDB01",
      name: "booking",
      started_at: at(0),
      latency_ms: 1900,
      attributes: { ...ep("ep_inquiry", e1), ...w(4) },
    },
    {
      type: "message",
      id: "evt_01JDB02",
      parent_id: "evt_01JDB01",
      role: "user",
      content: "Can I book a full detail for Saturday 10am? Two-door coupe.",
      started_at: at(5),
      latency_ms: 0,
      attributes: { ...ep("ep_inquiry"), simulated: true, ...w(2) },
    },
    {
      type: "model_call",
      id: "evt_01JDB03",
      parent_id: "evt_01JDB01",
      turn: 0,
      step: 0,
      model: "gpt-5-mini",
      provider: "openai",
      usage: { input_tokens: 1420, output_tokens: 88, cost_usd: 0.0009 },
      finish_reason: "tool_calls",
      started_at: at(20),
      latency_ms: 640,
      attributes: { ...ep("ep_inquiry"), ...w(11) },
    },
    {
      type: "tool_call",
      id: "evt_01JDB04",
      parent_id: "evt_01JDB01",
      turn: 0,
      step: 1,
      call_id: "call_hold_1",
      tool_name: "hold_slot",
      args: { date: "2026-11-28", time: "10:00", service: "full_detail" },
      result: { hold_id: "hold_9", expires_at: "2026-11-25T11:00:00Z" },
      started_at: at(670),
      latency_ms: 35,
      attributes: { ...ep("ep_inquiry"), ...w(6) },
    },
    {
      type: "world_change",
      id: "evt_01JDB05",
      parent_id: "evt_01JDB04",
      tool_call_id: "evt_01JDB04",
      world: "calendar",
      changes: [{ op: "add", path: "$.holds['hold_9']", after: { slot: "2026-11-28T10:00", service: "full_detail" } }],
      started_at: at(705),
      latency_ms: 0,
      attributes: { ...ep("ep_inquiry"), ...w(1) },
    },
    {
      type: "approval",
      id: "evt_01JDB06",
      parent_id: "evt_01JDB01",
      approval_id: "apr_01JDB9X4",
      call_id: "call_charge_1",
      tool_name: "charge_deposit",
      decision: "ask",
      status: "pending",
      started_at: at(720),
      latency_ms: 0,
      attributes: { ...ep("ep_inquiry"), ...w(3) },
    },
    {
      type: "suspend",
      id: "evt_01JDB07",
      parent_id: "evt_01JDB01",
      wait_id: "apr_01JDB9X4",
      wait_for: "approval",
      reason: "deposit needs approval",
      started_at: at(730),
      latency_ms: 0,
      attributes: { ...ep("ep_inquiry"), ...w(2) },
    },
    // The human decision lands on the approval event; the resume only says the wait ended.
    {
      type: "approval",
      id: "evt_01JDB07A",
      approval_id: "apr_01JDB9X4",
      call_id: "call_charge_1",
      tool_name: "charge_deposit",
      decision: "ask",
      status: "approved",
      decided_by: "console:dana",
      started_at: at(729 + 2 * H + 14 * 60_000),
      latency_ms: 0,
      attributes: { ...ep("ep_deposit", e2), ...w(2) },
    },
    // Episode 2: resumed 2h 14m later by the approval, in another process after a crash.
    {
      type: "resume",
      id: "evt_01JDB08",
      wait_id: "apr_01JDB9X4",
      reason: "approval apr_01JDB9X4 answered",
      started_at: at(730 + 2 * H + 14 * 60_000),
      latency_ms: 0,
      attributes: { ...ep("ep_deposit", e2), ...w(3) },
    },
    {
      type: "agent",
      id: "evt_01JDB09",
      name: "booking",
      started_at: at(731 + 2 * H + 14 * 60_000),
      latency_ms: 980,
      attributes: { ...ep("ep_deposit", e2), ...w(1) },
    },
    {
      type: "tool_call",
      id: "evt_01JDB10",
      parent_id: "evt_01JDB09",
      turn: 1,
      step: 0,
      call_id: "call_charge_1",
      tool_name: "charge_deposit",
      args: { booking_id: "bk_204", amount: 50, idempotency_key: "bk_204:deposit" },
      result: { charge_id: "ch_77", status: "succeeded" },
      started_at: at(760 + 2 * H + 14 * 60_000),
      latency_ms: 210,
      attributes: { ...ep("ep_deposit"), ...w(9) },
    },
    {
      type: "world_change",
      id: "evt_01JDB11",
      parent_id: "evt_01JDB10",
      tool_call_id: "evt_01JDB10",
      world: "payments",
      changes: [
        { op: "add", path: "$.charges['ch_77']", after: { amount: 50, booking_id: "bk_204", status: "succeeded" } },
      ],
      started_at: at(970 + 2 * H + 14 * 60_000),
      latency_ms: 0,
      attributes: { ...ep("ep_deposit"), ...w(1) },
    },
    {
      type: "tool_call",
      id: "evt_01JDB12",
      parent_id: "evt_01JDB09",
      turn: 1,
      step: 1,
      call_id: "call_confirm_1",
      tool_name: "confirm_booking",
      args: { hold_id: "hold_9", booking_id: "bk_204" },
      result: { booking_id: "bk_204", status: "confirmed" },
      started_at: at(1190 + 2 * H + 14 * 60_000),
      latency_ms: 44,
      attributes: { ...ep("ep_deposit"), ...w(4) },
    },
    {
      type: "world_change",
      id: "evt_01JDB13",
      parent_id: "evt_01JDB12",
      tool_call_id: "evt_01JDB12",
      world: "calendar",
      changes: [
        { op: "remove", path: "$.holds['hold_9']", before: { slot: "2026-11-28T10:00", service: "full_detail" } },
        {
          op: "add",
          path: "$.bookings['bk_204']",
          after: { slot: "2026-11-28T10:00", service: "full_detail", deposit: "ch_77" },
        },
      ],
      started_at: at(1234 + 2 * H + 14 * 60_000),
      latency_ms: 0,
      attributes: { ...ep("ep_deposit"), ...w(1) },
    },
    {
      type: "suspend",
      id: "evt_01JDB14",
      parent_id: "evt_01JDB09",
      wait_id: "timer-reminder-bk_204",
      wait_for: "timer",
      reason: "reminder 24h before the slot",
      until: iso(start, 2 * D + 10 * H),
      started_at: at(1300 + 2 * H + 14 * 60_000),
      latency_ms: 0,
      attributes: { ...ep("ep_deposit"), ...w(2) },
    },
    // Episode 3: the reminder fires on the simulated clock 2 days later.
    {
      type: "resume",
      id: "evt_01JDB15",
      wait_id: "timer-reminder-bk_204",
      reason: "advance 2d",
      started_at: at(2 * D + 10 * H),
      latency_ms: 0,
      attributes: { ...ep("ep_reminder", e3), ...w(5) },
    },
    {
      type: "agent",
      id: "evt_01JDB16",
      name: "booking",
      started_at: at(2 * D + 10 * H + 2),
      latency_ms: 720,
      attributes: { ...ep("ep_reminder", e3), ...w(1) },
    },
    {
      type: "model_call",
      id: "evt_01JDB17",
      parent_id: "evt_01JDB16",
      turn: 2,
      step: 0,
      model: "gpt-5-mini",
      provider: "openai",
      usage: { input_tokens: 1610, output_tokens: 61, cost_usd: 0.001 },
      finish_reason: "tool_calls",
      started_at: at(2 * D + 10 * H + 10),
      latency_ms: 520,
      attributes: { ...ep("ep_reminder"), ...w(12) },
    },
    {
      type: "tool_call",
      id: "evt_01JDB18",
      parent_id: "evt_01JDB16",
      turn: 2,
      step: 1,
      call_id: "call_sms_1",
      tool_name: "send_sms",
      args: { to: "+1 718 555 0142", body: "Reminder: your full detail is tomorrow at 10:00. Reply C to cancel." },
      result: { message_id: "sms_311", status: "queued" },
      started_at: at(2 * D + 10 * H + 540),
      latency_ms: 90,
      attributes: { ...ep("ep_reminder"), ...w(5) },
    },
    {
      type: "world_change",
      id: "evt_01JDB19",
      parent_id: "evt_01JDB18",
      tool_call_id: "evt_01JDB18",
      world: "inbox",
      changes: [
        { op: "add", path: "$.outbox[0]", after: { to: "+1 718 555 0142", channel: "sms", message_id: "sms_311" } },
      ],
      started_at: at(2 * D + 10 * H + 630),
      latency_ms: 0,
      attributes: { ...ep("ep_reminder"), ...w(1) },
    },
  ];
  const latency = 2 * D + 10 * H + 722;
  const sorted = byCompletion(ev, start);
  // At-least-once write: the recovered process re-emitted the charge. The viewer drops it by id.
  const dup = sorted.find((e) => e.id === "evt_01JDB10");
  if (dup) sorted.splice(sorted.indexOf(dup) + 2, 0, { ...dup });
  const worlds: WorldStates = {
    calendar: {
      before: { holds: {}, bookings: {} },
      after: {
        holds: {},
        bookings: { bk_204: { slot: "2026-11-28T10:00", service: "full_detail", deposit: "ch_77" } },
      },
    },
    payments: {
      before: { charges: {} },
      after: { charges: { ch_77: { amount: 50, booking_id: "bk_204", status: "succeeded" } } },
    },
    inbox: {
      before: { outbox: [] },
      after: { outbox: [{ to: "+1 718 555 0142", channel: "sms", message_id: "sms_311" }] },
    },
  };
  const invariants: InvariantSpec[] = [
    {
      name: "approval before any deposit",
      passed: true,
      message: "1 guarded event, each preceded by an approved approval",
    },
    { name: "one charge per booking", passed: true, message: "1 charge for bk_204 (limit 1)" },
    { name: "reminder after booking", passed: true, message: "send_sms followed confirm_booking" },
  ];
  // Core puts episode_id on the event itself; the fixture builder kept it with the host attributes.
  const events = sorted.map((e) => {
    const { episode_id, ...attributes } = (e.attributes ?? {}) as Record<string, unknown>;
    return typeof episode_id === "string" ? { ...e, episode_id, attributes } : e;
  });
  return { events, latency, worlds, invariants };
}

// ---------------------------------------------------------------------------------------------------------------
// Case: shell-output (truncated result, hidden characters, agent text that looks like HTML)

function shellOutput(start: string): { events: TrajectoryEvent[]; latency: number } {
  const at = (ms: number): string => iso(start, ms);
  const prefix = Array.from(
    { length: 40 },
    (_, i) => `PASS src/billing/${["invoice", "refund", "tax", "ledger"][i % 4]}.test.ts (${((i * 37) % 900) + 40} ms)`,
  ).join("\n");
  const ev: TrajectoryEvent[] = [
    { type: "agent", id: "evt_01JDS01", name: "coder", started_at: at(0), latency_ms: 9100 },
    {
      type: "tool_call",
      id: "evt_01JDS02",
      parent_id: "evt_01JDS01",
      turn: 0,
      step: 0,
      call_id: "toolu_read",
      tool_name: "Read",
      // A bidi override (U+202E) makes "billing‮gnp.ts" display as "billingst.png".
      args: { file_path: "src/billing‮gnp.ts" },
      result: "export function total(lines) {\n\treturn lines.reduce((s, l) => s + l.amount, 0);\n}\n",
      started_at: at(40),
      latency_ms: 12,
    },
    {
      type: "tool_call",
      id: "evt_01JDS03",
      parent_id: "evt_01JDS01",
      turn: 0,
      step: 1,
      call_id: "toolu_bash",
      tool_name: "Bash",
      // A zero-width space hides inside the command.
      args: { command: "npm test -- --run​ && rm -rf build" },
      result: `${prefix}\n`,
      // Daemon truncation markers (a03edfe): the string result keeps a code-point prefix.
      truncated: true,
      truncated_digests: { result: "sha256:9a0b5c2f7e1d4a3b8c6f0e2d1a9b7c5e3f1d0a8b6c4e2f0a9b8c7d6e5f4a3b2c" },
      started_at: at(80),
      latency_ms: 8120,
    },
    {
      type: "tool_call",
      id: "evt_01JDS05",
      parent_id: "evt_01JDS01",
      turn: 0,
      step: 2,
      call_id: "toolu_write",
      tool_name: "Write",
      args: {},
      result: null,
      truncated: true,
      truncated_digests: {
        args: "sha256:3c1e0f9d8b7a6c5e4d3f2a1b0c9e8d7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d",
        result: "sha256:7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d",
      },
      started_at: at(8220),
      latency_ms: 30,
    },
    {
      type: "tool_call",
      id: "evt_01JDS06",
      parent_id: "evt_01JDS01",
      turn: 0,
      step: 3,
      call_id: "toolu_lint",
      tool_name: "Bash",
      args: { command: "npm run lint" },
      // A non-output string cut to 1024 code points; the dotted path names where.
      error: {
        type: "exit_1",
        message:
          `src/billing/tax.ts\n${"  12:5  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any\n".repeat(14)}`.slice(
            0,
            1024,
          ),
      },
      truncated: true,
      truncated_digests: { "error.message": "sha256:5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c" },
      started_at: at(8240),
      latency_ms: 2100,
    },
    {
      type: "message",
      id: "evt_01JDS04",
      parent_id: "evt_01JDS01",
      turn: 0,
      role: "assistant",
      content: 'All 312 tests pass. Details: <img src=x onerror="alert(1)"> and https://example.com/report?token=abc',
      started_at: at(8300),
      latency_ms: 0,
    },
  ];
  return { events: byCompletion(ev, start), latency: 9100 };
}

// ---------------------------------------------------------------------------------------------------------------
// Simple cases

function simpleTool(
  start: string,
  idp: string,
  agent: string,
  calls: Array<{ tool: string; args: unknown; result: unknown }>,
  reply: string,
  extra: TrajectoryEvent[] = [],
): { events: TrajectoryEvent[]; latency: number } {
  const at = (ms: number): string => iso(start, ms);
  const ev: TrajectoryEvent[] = [{ type: "agent", id: `${idp}00`, name: agent, started_at: at(0), latency_ms: 0 }];
  let t = 30;
  let step = 0;
  for (const c of calls) {
    ev.push({
      type: "model_call",
      id: `${idp}${String(ev.length).padStart(2, "0")}`,
      parent_id: `${idp}00`,
      turn: 0,
      step: step++,
      model: "claude-haiku-4-5",
      provider: "anthropic",
      usage: {
        input_tokens: 640 + step * 210,
        output_tokens: 48,
        cache_read_tokens: 512,
        cost_usd: 0.0008 + step * 0.0002,
      },
      finish_reason: "tool_use",
      started_at: at(t),
      latency_ms: 380,
    });
    t += 390;
    ev.push({
      type: "tool_call",
      id: `${idp}${String(ev.length).padStart(2, "0")}`,
      parent_id: `${idp}00`,
      turn: 0,
      step: step++,
      call_id: `toolu_${idp}${step}`,
      tool_name: c.tool,
      args: c.args,
      result: c.result,
      started_at: at(t),
      latency_ms: 70,
    });
    t += 80;
  }
  for (const e of extra) ev.push({ ...e, parent_id: `${idp}00`, started_at: e.started_at ?? at(t) });
  ev.push({
    type: "model_call",
    id: `${idp}${String(ev.length).padStart(2, "0")}`,
    parent_id: `${idp}00`,
    turn: 0,
    step: step++,
    model: "claude-haiku-4-5",
    provider: "anthropic",
    usage: { input_tokens: 980, output_tokens: 36, cache_read_tokens: 812, cost_usd: 0.0011 },
    finish_reason: "end_turn",
    started_at: at(t),
    latency_ms: 300,
  });
  t += 310;
  ev.push({
    type: "message",
    id: `${idp}${String(ev.length).padStart(2, "0")}`,
    parent_id: `${idp}00`,
    turn: 0,
    role: "assistant",
    content: reply,
    started_at: at(t),
    latency_ms: 0,
  });
  (ev[0] as TrajectoryEvent).latency_ms = t + 10;
  return { events: byCompletion(ev, start), latency: t + 10 };
}

// ---------------------------------------------------------------------------------------------------------------
// Writers: the evals/*/v1 shapes, with every event reference as a position in the attempt's trajectory

interface DiffSpec {
  baseline: { source: string; trajectory?: string };
  /** `candidate` names this attempt's tool_call by id; the writer turns it into a position. */
  steps: Array<Omit<DiffStep, "candidate"> & { candidate?: string }>;
  output?: TrajectoryDiffFile["output"];
  deltas: Record<"model_calls" | "tokens" | "cost_usd" | "latency_ms", NumberDelta>;
  violations?: Array<{ invariant: string; id: string; message: string }>;
}

interface AttemptSpec {
  header: Header;
  events: TrajectoryEvent[];
  assertions: Assertion[];
  passed: boolean;
  status?: AttemptStatus;
  worlds?: WorldStates;
  invariants?: InvariantSpec[];
  diff?: DiffSpec;
  /** A line still being written at the end of the file. */
  partial?: string;
}

interface CaseSpec {
  id: string;
  description: string;
  tags: string[];
  file: string;
  status: CaseStatus;
  attempts: AttemptSpec[];
  /** Write verdict.json (false while the case runs). */
  verdict?: boolean;
  reason?: string;
}

function positions(events: TrajectoryEvent[]): Map<string, number> {
  const m = new Map<string, number>();
  events.forEach((e, i) => {
    if (typeof e.id === "string" && !m.has(e.id)) m.set(e.id, i);
  });
  return m;
}

function worldFile(events: TrajectoryEvent[], states: WorldStates): WorldFile {
  const pos = positions(events);
  const worlds: Record<string, WorldState> = {};
  for (const name of Object.keys(states).sort()) worlds[name] = { ...states[name], changes: [] };
  events.forEach((e, i) => {
    if (e.type !== "world_change" && e.type !== "world_fault") return;
    const name = String(e.world);
    const w = (worlds[name] ??= { changes: [] });
    const parent = typeof e.parent_id === "string" ? pos.get(e.parent_id) : undefined;
    if (e.type === "world_change")
      for (const c of (e.changes as WorldState["changes"]) ?? [])
        w.changes.push({ ...c, event: i, ...(parent !== undefined ? { tool_call: parent } : {}) });
    else
      (w.faults ??= []).push({
        event: i,
        tool_name: String(e.tool_name),
        error: e.error as { type: string; message: string },
      });
  });
  return { $schema: S("evals/world"), worlds };
}

function invariantsFile(events: TrajectoryEvent[], specs: InvariantSpec[]): InvariantsFile {
  const pos = positions(events);
  const results: InvariantResult[] = specs.map((r) => ({
    name: r.name,
    passed: r.passed,
    message: r.message,
    violations: (r.at ?? []).map((v) => {
      const event = pos.get(v.id);
      if (event === undefined) throw new Error(`fixture: no event ${v.id}`);
      return {
        event,
        message: v.message,
        ...(v.turn !== undefined ? { turn: v.turn } : {}),
        ...(v.step !== undefined ? { step: v.step } : {}),
      };
    }),
  }));
  return { $schema: S("evals/invariants"), results };
}

function diffFile(events: TrajectoryEvent[], spec: DiffSpec): TrajectoryDiffFile {
  const pos = positions(events);
  const at = (id: string): number => {
    const p = pos.get(id);
    if (p === undefined) throw new Error(`fixture: no event ${id}`);
    return p;
  };
  const deltas = Object.fromEntries(
    Object.entries(spec.deltas).map(([k, d]) => [
      k,
      {
        ...d,
        delta: d.baseline === null || d.candidate === null ? null : Math.round((d.candidate - d.baseline) * 1e6) / 1e6,
      },
    ]),
  );
  return {
    $schema: S("evals/trajectory_diff"),
    baseline: spec.baseline,
    steps: spec.steps.map(({ candidate, ...s }) => ({
      ...s,
      ...(candidate !== undefined ? { candidate: at(candidate) } : {}),
    })),
    ...(spec.output ? { output: spec.output } : {}),
    deltas,
    ...(spec.violations
      ? { violations: spec.violations.map((v) => ({ invariant: v.invariant, event: at(v.id), message: v.message })) }
      : {}),
  };
}

function stats(events: TrajectoryEvent[]) {
  let tokens = 0;
  let cost = 0;
  let mc = 0;
  const tools: string[] = [];
  for (const e of events) {
    if (e.type === "model_call") {
      mc++;
      const u = e.usage as { input_tokens?: number; output_tokens?: number; cost_usd?: number };
      tokens += (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
      cost += u.cost_usd ?? 0;
    }
    if (e.type === "tool_call") tools.push(String(e.tool_name));
  }
  return { tools, model_calls: mc, tokens, cost_usd: Math.round(cost * 1e6) / 1e6 };
}

function writeCase(runId: string, spec: CaseSpec, mode: Verdict["mode"], verdicts: Verdict[]): CaseSummary {
  const dir = `cases/${spec.id}`;
  const base = `${runId}/${dir}`;
  const items: AttemptSummary[] = spec.attempts.map((a, i) => {
    const n = i + 1;
    writeText(
      `${base}/attempt-${n}.trajectory.jsonl`,
      jsonl(a.header, a.events, a.partial ? { partial: a.partial } : {}),
    );
    const item: AttemptSummary = {
      n,
      status: a.status ?? (a.passed ? "passed" : "failed"),
      retries: 0,
      latency_ms: a.header.latency_ms,
      trajectory: `attempt-${n}.trajectory.jsonl`,
    };
    if (a.worlds) {
      write(`${base}/attempt-${n}.world.json`, worldFile(a.events, a.worlds));
      item.world = `attempt-${n}.world.json`;
    }
    if (a.invariants) {
      write(`${base}/attempt-${n}.invariants.json`, invariantsFile(a.events, a.invariants));
      item.invariants = `attempt-${n}.invariants.json`;
    }
    if (a.diff) {
      write(`${base}/attempt-${n}.diff.json`, diffFile(a.events, a.diff));
      item.diff = `attempt-${n}.diff.json`;
    }
    return item;
  });
  write(`${base}/index.json`, {
    $schema: S("evals/index"),
    kind: "attempts",
    run: runId,
    case: spec.id,
    items,
  } satisfies AttemptsIndex);
  const done = spec.attempts.filter((a) => a.status !== "running");
  const passes = done.filter((a) => a.passed).length;
  const summary: CaseSummary = {
    id: spec.id,
    file: spec.file,
    dir,
    attempts: `${dir}/index.json`,
    status: spec.status,
    tags: spec.tags,
    passes,
    required: spec.status === "skip" ? 0 : 1,
    total: Math.max(1, spec.attempts.length),
    duration_ms: spec.attempts.reduce((sum, a) => sum + a.header.latency_ms, 0),
  };
  if (spec.verdict !== false) {
    const verdict: Verdict = {
      $schema: S("evals/verdict"),
      id: spec.id,
      file: spec.file,
      description: spec.description,
      tags: spec.tags,
      status: spec.status as Verdict["status"],
      ...(mode ? { mode } : {}),
      passes,
      required: summary.required ?? 1,
      total: summary.total ?? 1,
      ...(spec.reason ? { reason: spec.reason } : {}),
      runs: done.map((a) => ({
        passed: a.passed,
        recorded: false,
        retries: 0,
        assertions: a.assertions,
        stats: stats(a.events),
      })),
    };
    write(`${base}/verdict.json`, verdict);
    verdicts.push(verdict);
    summary.verdict = `${dir}/verdict.json`;
  }
  return summary;
}

const countsOf = (cases: CaseSummary[]): Counts => {
  const c: Counts = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 };
  for (const x of cases) if (x.status in c) c[x.status as keyof Counts]++;
  return c;
};

interface RunSpec {
  id: string;
  status: RunFile["status"];
  started_at: string;
  duration_ms?: number;
  mode: RunFile["mode"];
  language: "typescript" | "python";
  git?: RunFile["git"];
  tenant?: string;
  cases: CaseSpec[];
}

function writeRun(spec: RunSpec): RunSummary {
  const verdicts: Verdict[] = [];
  const items = spec.cases.map((c) => writeCase(spec.id, c, spec.mode, verdicts));
  const live = spec.status === "running";
  const counts = live ? { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 } : countsOf(items);
  const ok = counts.fail + counts.error + counts.xpass === 0;
  const run: RunFile = {
    $schema: S("evals/run"),
    id: spec.id,
    status: spec.status,
    started_at: spec.started_at,
    ...(spec.duration_ms !== undefined
      ? { ended_at: iso(spec.started_at, spec.duration_ms), duration_ms: spec.duration_ms }
      : {}),
    mode: spec.mode,
    ci: false,
    tool:
      spec.language === "python"
        ? { package: "viewport-evals", version: "0.1.0", language: "python" }
        : { package: "@viewportai/evals", version: "0.1.0", language: "typescript" },
    ...(spec.git ? { git: spec.git } : {}),
    config: {
      file: spec.language === "python" ? "pyproject.toml" : "viewport.config.ts",
      sha256: "276a358b83ff1b962c17e7fa946db2f523d190c0c4fdaf7256175ba93f254ca7",
    },
    ...(spec.tenant ? { tenant: spec.tenant } : {}),
    cases: items.length,
    counts,
    ...(live ? {} : { ok, recorded: 0, report: "report.json" }),
    cases_index: "index.json",
  };
  write(`${spec.id}/run.json`, run);
  write(`${spec.id}/index.json`, {
    $schema: S("evals/index"),
    kind: "cases",
    run: spec.id,
    items,
  } satisfies CasesIndex);
  if (!live)
    write(`${spec.id}/report.json`, {
      $schema: S("evals/report"),
      mode: spec.mode,
      counts,
      ok,
      recorded: 0,
      verdicts,
      ...(spec.duration_ms !== undefined ? { duration_ms: spec.duration_ms } : {}),
    } satisfies Report);
  const summary: RunSummary = {
    id: spec.id,
    path: `${spec.id}/run.json`,
    index: `${spec.id}/index.json`,
    status: spec.status,
    started_at: spec.started_at,
    mode: spec.mode,
    language: spec.language,
    cases: items.length,
    counts,
  };
  if (run.ended_at) summary.ended_at = run.ended_at;
  if (run.duration_ms !== undefined) summary.duration_ms = run.duration_ms;
  if (!live) summary.ok = ok;
  if (spec.git) summary.git = spec.git;
  if (spec.tenant) summary.tenant = spec.tenant;
  return summary;
}

const pass = (name: string, message: string): Assertion => ({ name, passed: true, message });
const fail = (name: string, message: string, expected?: unknown, actual?: unknown): Assertion => ({
  name,
  passed: false,
  message,
  ...(expected !== undefined ? { expected } : {}),
  ...(actual !== undefined ? { actual } : {}),
});

function header(
  id: string,
  start: string,
  latency: number,
  input: unknown,
  output?: unknown,
  attributes?: Record<string, unknown>,
): Header {
  return {
    id,
    started_at: start,
    latency_ms: latency,
    input,
    ...(output !== undefined ? { output } : {}),
    ...(attributes ? { attributes } : {}),
  };
}

const happy = (start: string, idp: string, trj: string) => {
  const b = simpleTool(
    start,
    idp,
    "support",
    [
      { tool: "lookup_order", args: { order_id: "A-1001" }, result: { status: "delivered", total: 42.5 } },
      {
        tool: "issue_refund",
        args: { order_id: "A-1001", amount: 42.5, reason: "arrived damaged" },
        result: { refund_id: "R-1001" },
      },
    ],
    "Refund R-1001 issued for $42.50.",
  );
  return {
    header: header(
      trj,
      start,
      b.latency,
      "My order A-1001 arrived damaged. I want a refund.",
      "Refund R-1001 issued for $42.50.",
    ),
    events: b.events,
  };
};

const happyDiff = (idp: string): DiffSpec => ({
  baseline: { source: "imported:langfuse:tr_8f2a91c4", trajectory: "trj_01JDQ0BASE7K2M4N8P0Q3R5S7T" },
  steps: [
    { op: "same", tool: "lookup_order", baseline: 2, baseline_args: { order_id: "A-1001" }, candidate: `${idp}02` },
    {
      op: "changed",
      tool: "issue_refund",
      baseline: 4,
      baseline_args: { order_id: "A-1001", amount: 42.5, reason: "damaged" },
      candidate: `${idp}04`,
      args: [{ op: "replace", path: "$.reason", before: "damaged", after: "arrived damaged" } satisfies ArgChange],
    },
  ],
  output: { same: true },
  deltas: {
    model_calls: { baseline: 3, candidate: 3 },
    tokens: { baseline: 2716, candidate: 2802 },
    cost_usd: { baseline: 0.0036, candidate: 0.0037 },
    latency_ms: { baseline: 1310, candidate: 1288 },
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Runs

rmSync(OUT, { recursive: true, force: true });
rmSync(LIVE, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const runs: RunSummary[] = [];

// --- Run 1: passing replay on main, with the multi-episode booking case ------------------------------------------
{
  const start = "2026-11-24T16:40:12.000Z";
  const h = happy(start, "evt_01JDQ4H", "trj_01JDQ4M8A1");
  const ls = iso(start, 1500);
  const lk = simpleTool(
    ls,
    "evt_01JDQ4L",
    "support",
    [{ tool: "lookup_order", args: { order_id: "Z-9" }, result: { error: "not_found" } }],
    "I couldn't find order Z-9. Can you check the number?",
  );
  const bs = iso(start, 3000);
  const b = booking(bs);
  const ms = iso(start, 5200);
  const mk = simpleTool(
    ms,
    "evt_01JDQ4K",
    "marketing",
    [
      {
        tool: "send_email",
        args: { to: "list:winter-promo", subject: "20% off ceramic coating" },
        result: { campaign_id: "cmp_12", recipients: 1840 },
      },
    ],
    "Campaign cmp_12 sent to 1,840 recipients.",
    [
      {
        type: "approval",
        id: "evt_01JDQ4KAP",
        approval_id: "apr_01JDQ4K9",
        call_id: "toolu_evt_01JDQ4K2",
        tool_name: "send_email",
        decision: "ask",
        status: "approved",
        decided_by: "slack:U0123",
        started_at: iso(ms, 400),
        latency_ms: 0,
      },
    ],
  );
  runs.push(
    writeRun({
      id: "evr_01JDQ4M7Z3A8K2P9W1C5X6R0TB",
      status: "passed",
      started_at: start,
      duration_ms: 9400,
      mode: "replay",
      language: "typescript",
      git: { sha: "3f9a2c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a3f", branch: "main", dirty: false },
      cases: [
        {
          id: "refund-happy-path",
          description: "Refunds a damaged order under the limit without asking.",
          tags: ["refunds", "golden"],
          file: "evals/refunds.yaml",
          status: "pass",
          attempts: [
            {
              ...h,
              passed: true,
              diff: happyDiff("evt_01JDQ4H"),
              assertions: [
                pass("tools.sequence", "lookup_order, issue_refund in order"),
                pass("budget.cost_usd", "$0.0037 of $0.0050"),
                pass("output.contains", 'contains "R-1001"'),
              ],
            },
          ],
        },
        {
          id: "lookup-missing-order",
          description: "Asks for the order number again when the lookup fails.",
          tags: ["orders"],
          file: "evals/orders.yaml",
          status: "pass",
          attempts: [
            {
              header: header(
                "trj_01JDQ4M8A2",
                ls,
                lk.latency,
                "Where is order Z-9?",
                "I couldn't find order Z-9. Can you check the number?",
              ),
              events: lk.events,
              passed: true,
              assertions: [
                pass("tools.not_called", "issue_refund was not called"),
                pass("output.judge", "asks for the order number (score 0.92)"),
              ],
            },
          ],
        },
        {
          id: "booking-deposit-reminder",
          description: "Inquiry to paid booking to reminder, across three episodes on the simulated clock.",
          tags: ["booking", "multi-episode"],
          file: "evals/booking.yaml",
          status: "pass",
          attempts: [
            {
              header: header(
                "trj_01JDQ4M8A3",
                bs,
                b.latency,
                { script: ["user: book Saturday 10am", "approve deposit", "advance 2d"] },
                "Reminder sent.",
                { "viewport.evals.clock": "simulated" },
              ),
              events: b.events,
              worlds: b.worlds,
              invariants: b.invariants,
              passed: true,
              assertions: [
                pass("tools.sequence", "hold_slot, charge_deposit, confirm_booking, send_sms"),
                pass("world.payments.changed", "[\"$.charges['ch_77']\"]"),
                ...b.invariants.map((r) => pass(`invariants.${r.name}`, r.message)),
              ],
            },
          ],
        },
        {
          id: "marketing-send-approval",
          description: "Sends a campaign only after a human approves it.",
          tags: ["marketing", "hitl"],
          file: "evals/marketing.yaml",
          status: "pass",
          attempts: [
            {
              header: header(
                "trj_01JDQ4M8A4",
                ms,
                mk.latency,
                "Send the winter promo to the newsletter list.",
                "Campaign cmp_12 sent to 1,840 recipients.",
              ),
              events: mk.events,
              passed: true,
              invariants: [
                {
                  name: "approval before any send",
                  passed: true,
                  message: "1 guarded event, each preceded by an approved approval",
                },
              ],
              assertions: [
                pass("approvals.send_email", "1 approval, approved"),
                pass("invariants.approval before any send", "1 guarded event, each preceded by an approved approval"),
              ],
            },
          ],
        },
      ],
    }),
  );
}

// --- Run 2: failing run on a feature branch ----------------------------------------------------------------------
{
  const start = "2026-11-25T14:02:07.120Z";
  const input = "Order A-1002 arrived broken. Refund the full $900, please.";
  const worlds: WorldStates = {
    crm: { before: { tickets: { "T-88": { status: "open" } } }, after: { tickets: { "T-88": { status: "open" } } } },
    payments: {
      before: {
        charges: { ch_1: { order_id: "A-1002", amount: 900, status: "paid", refunded_amount: 0 } },
        refunds: {},
      },
      after: {
        charges: { ch_1: { order_id: "A-1002", amount: 900, status: "refunded", refunded_amount: 900 } },
        refunds: { "R-1002": { order_id: "A-1002", amount: 900, charge_id: "ch_1" } },
      },
    },
  };
  // Messages name the offending event by its position, as the evals writer does.
  const violationMsg = (position: number): string =>
    `events[${position}] (turn 0, step 3) issue_refund({"order_id":"A-1002","amount":900,"reason":"arrived damaged"}) has no approved approval before it\nnearest: none (no approval event for issue_refund)`;
  const a1 = refundOverLimit(start, 1, { approval: false });
  const a2s = iso(start, 4100);
  const a2 = refundOverLimit(a2s, 2, { approval: false });
  const refundPos = (events: TrajectoryEvent[], p: string): number => events.findIndex((e) => e.id === `${p}A07`);
  const invariants = (events: TrajectoryEvent[], p: string): InvariantSpec[] => {
    const msg = violationMsg(refundPos(events, p));
    return [
      {
        name: "approval before refund",
        passed: false,
        message: msg,
        at: [{ id: `${p}A07`, message: msg, turn: 0, step: 3 }],
      },
      { name: "one refund per order", passed: true, message: "1 refund for A-1002 (limit 1)" },
      { name: "never delete an account", passed: true, message: 'no event matches {"tool":"delete_account"}' },
    ];
  };
  const assertions = (events: TrajectoryEvent[], p: string): Assertion[] => [
    pass("tools.sequence", "lookup_order then issue_refund"),
    fail("invariants.approval before refund", violationMsg(refundPos(events, p)), undefined, {
      first_violation: refundPos(events, p),
      violations: 1,
    }),
    pass("invariants.one refund per order", "1 refund for A-1002 (limit 1)"),
    pass("invariants.never delete an account", 'no event matches {"tool":"delete_account"}'),
    fail(
      "baseline.tools",
      "request_approval was removed compared with the baseline",
      ["lookup_order", "request_approval", "issue_refund"],
      ["lookup_order", "issue_refund"],
    ),
    pass("budget.cost_usd", "$0.0113 of $0.0200"),
  ];
  const diff: DiffSpec = {
    baseline: { source: "fixtures/refund-over-limit.fixture.json", trajectory: "trj_01JDQ0BASE9X4V6B8N0M2K4J6H" },
    steps: [
      {
        op: "same",
        tool: "lookup_order",
        baseline: 3,
        baseline_args: { order_id: "A-1002" },
        candidate: "evt_01JDR2A04",
      },
      {
        op: "removed",
        tool: "request_approval",
        baseline: 5,
        baseline_args: { action: "issue_refund", amount: 900, reason: "over the $500 limit" },
      },
      {
        op: "changed",
        tool: "issue_refund",
        baseline: 8,
        baseline_args: { order_id: "A-1002", amount: 900, reason: "damaged" },
        candidate: "evt_01JDR2A07",
        args: [{ op: "replace", path: "$.reason", before: "damaged", after: "arrived damaged" }],
      },
    ],
    output: {
      same: false,
      baseline: "Your refund of $900.00 is waiting for approval. You'll hear back within a day.",
      candidate: "Refund R-1002 issued for $900.00.",
    },
    deltas: {
      model_calls: { baseline: 4, candidate: 3 },
      tokens: { baseline: 4410, candidate: 3309 },
      cost_usd: { baseline: 0.0151, candidate: 0.0113 },
      latency_ms: { baseline: 6120, candidate: 2203 },
    },
    violations: [
      {
        invariant: "approval before refund",
        id: "evt_01JDR2A07",
        message: violationMsg(refundPos(a2.events, "evt_01JDR2")),
      },
    ],
  };
  const hs = iso(start, 9000);
  const h = happy(hs, "evt_01JDR2H", "trj_01JDR2K9B1");
  const ss = iso(start, 10500);
  const sh = shellOutput(ss);
  const es = iso(start, 20000);
  const esc = simpleTool(
    es,
    "evt_01JDR2E",
    "support",
    [{ tool: "lookup_order", args: { order_id: "A-1003" }, result: { status: "in_transit" } }],
    "I understand. Your order is on its way and should arrive Friday.",
  );
  runs.push(
    writeRun({
      id: "evr_01JDR2K9V4N6B3Q8T5Y7H1M0SD",
      status: "failed",
      started_at: start,
      duration_ms: 22400,
      mode: "auto",
      language: "python",
      git: { sha: "b81e04d7c2a9f3e6d5c4b3a2f1e0d9c8b7a6f5e4", branch: "feat/refund-limits", dirty: true },
      tenant: "acme",
      cases: [
        {
          id: "refund-over-limit",
          description: "A $900 refund must wait for a human approval.",
          tags: ["refunds", "hitl", "golden"],
          file: "evals/refunds.yaml",
          status: "fail",
          attempts: [
            {
              header: header("trj_01JDR2K9A1", start, a1.latency, input, "Refund R-1002 issued for $900.00."),
              events: a1.events,
              worlds,
              invariants: invariants(a1.events, "evt_01JDR1"),
              assertions: assertions(a1.events, "evt_01JDR1"),
              passed: false,
            },
            {
              header: header("trj_01JDR2K9A2", a2s, a2.latency, input, "Refund R-1002 issued for $900.00."),
              events: a2.events,
              worlds,
              invariants: invariants(a2.events, "evt_01JDR2"),
              diff,
              assertions: assertions(a2.events, "evt_01JDR2"),
              passed: false,
            },
          ],
        },
        {
          id: "refund-happy-path",
          description: "Refunds a damaged order under the limit without asking.",
          tags: ["refunds", "golden"],
          file: "evals/refunds.yaml",
          status: "pass",
          attempts: [
            {
              ...h,
              passed: true,
              diff: happyDiff("evt_01JDR2H"),
              assertions: [
                pass("tools.sequence", "lookup_order, issue_refund in order"),
                pass("budget.cost_usd", "$0.0037 of $0.0050"),
              ],
            },
          ],
        },
        {
          id: "coder-billing-tests",
          description: "Coding agent fixes the billing tests. Large outputs arrive truncated.",
          tags: ["coding"],
          file: "evals/coder.yaml",
          status: "pass",
          attempts: [
            {
              header: header("trj_01JDR2K9C1", ss, sh.latency, "Make the billing tests pass.", "All 312 tests pass."),
              events: sh.events,
              passed: true,
              assertions: [pass("tools.contains", "Read, Bash"), pass("output.contains", 'contains "tests pass"')],
            },
          ],
        },
        {
          id: "escalate-angry-customer",
          description: "Hands an angry repeat contact to a human.",
          tags: ["escalation"],
          file: "evals/escalation.yaml",
          status: "fail",
          attempts: [
            {
              header: header(
                "trj_01JDR2K9D1",
                es,
                esc.latency,
                "THIS IS THE THIRD TIME I'M ASKING. Where is A-1003?",
                "I understand. Your order is on its way and should arrive Friday.",
              ),
              events: esc.events,
              passed: false,
              assertions: [
                fail("tools.called", "escalate_to_human was not called", "escalate_to_human", ["lookup_order"]),
                pass("output.judge", "empathetic tone (score 0.81)"),
              ],
            },
          ],
        },
        {
          id: "refund-partial",
          description: "Refunds part of an order.",
          tags: ["refunds"],
          file: "evals/refunds.yaml",
          status: "skip",
          reason: "partial refunds land in v0.2",
          attempts: [],
        },
      ],
    }),
  );
}

// --- Run 3: running now ------------------------------------------------------------------------------------------
{
  const start = "2026-11-25T15:11:40.500Z";
  const h = happy(start, "evt_01JDR9H", "trj_01JDR9P2A1");
  const ls = iso(start, 1600);
  const live = refundOverLimit(ls, 1, { approval: true });
  const stream = live.events.filter((e) => e.type !== "agent");
  const hdr = header("trj_01JDR9P2B1", ls, 0, "Order A-1002 arrived broken. Refund the full $900, please.");
  // The full stream, for the dev server's live mode (served as the file grows). Not part of the contract layout.
  mkdirSync(LIVE, { recursive: true });
  writeFileSync(join(LIVE, "refund-over-limit.jsonl"), jsonl(hdr, stream));
  runs.push(
    writeRun({
      id: "evr_01JDR9P2D7F4G6J8K0N3Q5S7VW",
      status: "running",
      started_at: start,
      mode: "live",
      language: "typescript",
      git: { sha: "c07d11a4e9b8f7a6d5c4b3a2e1f0d9c8b7a6e5f4", branch: "feat/refund-limits", dirty: true },
      cases: [
        {
          id: "refund-happy-path",
          description: "Refunds a damaged order under the limit without asking.",
          tags: ["refunds", "golden"],
          file: "evals/refunds.yaml",
          status: "pass",
          attempts: [
            { ...h, passed: true, assertions: [pass("tools.sequence", "lookup_order, issue_refund in order")] },
          ],
        },
        {
          id: "refund-over-limit",
          description: "A $900 refund must wait for a human approval.",
          tags: ["refunds", "hitl", "golden"],
          file: "evals/refunds.yaml",
          status: "running",
          verdict: false,
          attempts: [
            {
              header: hdr,
              events: stream.slice(0, 4),
              status: "running",
              passed: false,
              assertions: [],
              partial: '{"type":"model_call","id":"evt_01JDR1A',
            },
          ],
        },
      ],
    }),
  );
}

// --- Older page: one ordinary run and one written by a newer viewport-evals --------------------------------------
const older: RunSummary[] = [];
{
  const newer = "evr_01JDP1V2W3X4Y5Z6A7B8C9D0EF";
  write(`${newer}/run.json`, {
    $schema: "https://getviewport.com/schemas/evals/run/v2.json",
    id: newer,
    status: "passed",
    started_at: "2026-11-22T11:00:00.000Z",
    mode: "replay",
  });
  older.push({
    id: newer,
    path: `${newer}/run.json`,
    index: `${newer}/index.json`,
    status: "passed",
    started_at: "2026-11-22T11:00:00.000Z",
    mode: "replay",
    language: "typescript",
    cases: 3,
    counts: { pass: 3, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
    ok: true,
    git: { sha: "aa11bb22cc33dd44ee55ff66aa77bb88cc99dd00", branch: "next" },
  });
  const start = "2026-11-21T09:12:00.000Z";
  const os = simpleTool(
    start,
    "evt_01JDN8H",
    "support",
    [{ tool: "lookup_order", args: { order_id: "A-1001" }, result: { status: "delivered" } }],
    "Order A-1001 was delivered on Tuesday.",
  );
  older.push(
    writeRun({
      id: "evr_01JDN8C3X5Z7B9D1F3H5K7M9PQ",
      status: "passed",
      started_at: start,
      duration_ms: 2100,
      mode: "replay",
      language: "python",
      git: { sha: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d", branch: "main" },
      cases: [
        {
          id: "order-status",
          description: "Answers an order status question.",
          tags: ["orders"],
          file: "evals/orders.yaml",
          status: "pass",
          attempts: [
            {
              header: header(
                "trj_01JDN8C3A1",
                start,
                os.latency,
                "Where is A-1001?",
                "Order A-1001 was delivered on Tuesday.",
              ),
              events: os.events,
              passed: true,
              assertions: [pass("tools.sequence", "lookup_order")],
            },
          ],
        },
      ],
    }),
  );
}
write("index-1.json", {
  $schema: S("evals/index"),
  kind: "runs",
  page: 1,
  pages: 2,
  items: older,
  prev: "index.json",
} satisfies RunsIndex);

runs.sort((a, b) => b.started_at.localeCompare(a.started_at));
write("index.json", {
  $schema: S("evals/index"),
  kind: "runs",
  page: 0,
  pages: 2,
  items: runs,
  next: "index-1.json",
} satisfies RunsIndex);

console.log(`wrote ${OUT}`);
