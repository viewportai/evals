import { describe, expect, it } from "vitest";
import { hideCollapsed } from "../src/components/CaseTimeline.js";
import type { InvariantResult, Trajectory, TrajectoryEvent } from "../src/contract/types.js";
import { parseTrajectoryJsonl } from "../src/data/trajectory.js";
import {
  ancestorsOf,
  buildTimeline,
  categoryOf,
  dedupeEvents,
  type EventRow,
  episodeOf,
  type TimelineRow,
} from "../src/timeline/build.js";
import { describeChange, describeEvent, violationMessage, worldPath } from "../src/timeline/describe.js";
import { atPath, isTruncated, truncationsOf } from "../src/timeline/truncation.js";

const T0 = "2026-11-25T10:00:00.000Z";
const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();
const events = (rows: TimelineRow[]): EventRow[] => rows.filter((r): r is EventRow => r.kind === "event");
const shape = (rows: TimelineRow[]): string[] =>
  rows.map((r) =>
    r.kind === "event"
      ? `${"  ".repeat(r.depth)}${r.event.type}:${r.key}`
      : r.kind === "violation"
        ? `${"  ".repeat(r.depth)}! ${r.pin.result.name}`
        : r.kind === "gap"
          ? `${"  ".repeat(r.depth)}~ ${r.gap.suspend.wait_id}`
          : `# ${r.episode.id}`,
  );

/** The fixture failing attempt's shape, in completion order (the agent span completes last). */
const failing: Trajectory = {
  started_at: T0,
  events: [
    {
      type: "model_call",
      id: "m1",
      parent_id: "a",
      started_at: at(10),
      latency_ms: 800,
      usage: { input_tokens: 812, output_tokens: 64, cost_usd: 0.0034 },
    },
    {
      type: "tool_call",
      id: "t1",
      parent_id: "a",
      tool_name: "lookup_order",
      args: { order_id: "A-1" },
      started_at: at(820),
      latency_ms: 50,
    },
    {
      type: "tool_call",
      id: "t2",
      parent_id: "a",
      tool_name: "issue_refund",
      args: { amount: 900 },
      started_at: at(900),
      latency_ms: 120,
    },
    {
      type: "world_change",
      id: "w1",
      tool_call_id: "t2",
      world: "payments",
      changes: [{ op: "add", path: "$.refunds['R-1']", after: { amount: 900 } }],
      started_at: at(1020),
    },
    { type: "message", id: "msg", parent_id: "a", role: "assistant", content: "done", started_at: at(1100) },
    { type: "agent", id: "a", name: "support", started_at: at(0), latency_ms: 1200 },
  ],
};

describe("buildTimeline: nesting and order", () => {
  it("nests by parent_id, orders siblings by start, and puts world changes under their tool call", () => {
    const tl = buildTimeline(failing);
    expect(shape(tl.rows)).toEqual([
      "agent:a",
      "  model_call:m1",
      "  tool_call:t1",
      "  tool_call:t2",
      "    world_change:w1",
      "  message:msg",
    ]);
    const rows = events(tl.rows);
    expect(rows.map((r) => r.at)).toEqual([0, 10, 820, 900, 1020, 1100]);
    expect(rows.find((r) => r.key === "t2")?.hasChildren).toBe(true);
    expect(rows[0]?.position).toBe(5);
  });

  it("draws tree guides: roots have none, last children close the branch", () => {
    const rows = buildTimeline(failing).rows as EventRow[];
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey.m1).toMatchObject({ depth: 1, guides: [], last: false });
    expect(byKey.msg).toMatchObject({ depth: 1, last: true });
    expect(byKey.w1).toMatchObject({ depth: 2, guides: [true], last: true });
  });

  it("estimates starts from siblings when events have no timestamps (the real writer's output)", () => {
    const t = parseTrajectoryJsonl(
      [
        '{"id":"trj","started_at":"2026-11-25T23:42:53.810Z"}',
        '{"id":"m","type":"model_call","usage":{"input_tokens":10,"output_tokens":5,"cost_usd":0.001}}',
        '{"id":"c0","type":"tool_call","tool_name":"issue_refund","args":{"order_id":"A-1"}}',
        '{"id":"w0","type":"world_change","parent_id":"c0","world":"shop","changes":[]}',
      ].join("\n"),
    );
    const rows = events(buildTimeline(t).rows);
    expect(rows.map((r) => [r.key, r.estimated, r.position])).toEqual([
      ["m", true, 0],
      ["c0", true, 1],
      ["w0", true, 2],
    ]);
  });

  it("treats a missing parent or a cycle as a root, and keeps unknown types as generic rows", () => {
    const tl = buildTimeline({
      events: [
        { type: "tool_call", id: "x", parent_id: "y", tool_name: "a" },
        { type: "tool_call", id: "y", parent_id: "x", tool_name: "b" },
        { type: "custom.thing", id: "z", parent_id: "missing", payload: 1 },
        { type: "tool_call", id: "self", parent_id: "self", tool_name: "c" },
      ],
    });
    expect(events(tl.rows).map((r) => [r.key, r.depth, r.category])).toEqual([
      ["y", 0, "tool"],
      ["x", 1, "tool"],
      ["z", 0, "generic"],
      ["self", 0, "tool"],
    ]);
  });

  it("drops repeated ids and maps their positions to the first occurrence", () => {
    const tl = buildTimeline({
      events: [
        { type: "tool_call", id: "a", tool_name: "t" },
        { type: "tool_call", id: "a", tool_name: "t" },
        { type: "message", role: "user", content: "x" },
      ],
    });
    expect(tl.duplicates).toBe(1);
    expect(events(tl.rows)).toHaveLength(2);
    expect(tl.keyAt(1)).toBe("a");
    expect(tl.keyAt(2)).toBe("#2");
    expect(tl.keyAt(9)).toBeUndefined();
    expect(tl.keyAt(-1)).toBeUndefined();
    expect(dedupeEvents([{ type: "x", id: "a" }, { type: "x", id: "a" }, { type: "x" }])).toMatchObject({
      duplicates: 1,
    });
  });

  it("summarizes usage, cost, tools and errors", () => {
    const tl = buildTimeline({
      ...failing,
      events: [
        ...failing.events,
        {
          type: "model_call",
          id: "m2",
          usage: { input_tokens: 5, output_tokens: 1 },
          error: { type: "rate_limit", message: "slow down" },
        },
      ],
    });
    expect(tl.summary).toMatchObject({
      modelCalls: 2,
      toolCalls: 2,
      inputTokens: 817,
      outputTokens: 65,
      costUsd: 0.0034,
      errors: 1,
      elapsedMs: 1200,
    });
    expect(buildTimeline({ events: [] }).summary.costUsd).toBeNull();
    expect(buildTimeline({ events: "nope" as unknown as TrajectoryEvent[] }).rows).toEqual([]);
  });
});

describe("buildTimeline: invariant pins", () => {
  const results: InvariantResult[] = [
    {
      name: "approval before refund",
      passed: false,
      message: "m",
      violations: [{ event: 2, message: "issue_refund has no approval", turn: 0, step: 3 }],
    },
    { name: "held", passed: true, message: "ok", violations: [] },
    { name: "no events named", passed: false, message: "failed without a position", violations: [] },
    { name: "out of range", passed: false, message: "x", violations: [{ event: 99, message: "?" }] },
  ];

  it("pins each violation under the event at its position, after that event's children", () => {
    const tl = buildTimeline(failing, { invariants: results });
    expect(shape(tl.rows)).toEqual([
      "agent:a",
      "  model_call:m1",
      "  tool_call:t1",
      "  tool_call:t2",
      "    world_change:w1",
      "    ! approval before refund",
      "  message:msg",
    ]);
    const t2 = events(tl.rows).find((r) => r.key === "t2");
    expect(t2?.pins[0]?.violation.step).toBe(3);
    expect(tl.unpinned.map((r) => r.name)).toEqual(["no events named", "out of range"]);
  });

  it("tolerates results without a violations array", () => {
    const tl = buildTimeline(failing, {
      invariants: [{ name: "old", passed: false, message: "m" } as unknown as InvariantResult],
    });
    expect(tl.unpinned).toHaveLength(1);
  });
});

describe("buildTimeline: suspend, resume and episodes", () => {
  const H = 3_600_000;
  const stitched: Trajectory = {
    started_at: T0,
    events: [
      {
        type: "agent",
        id: "a1",
        name: "booking",
        started_at: at(0),
        latency_ms: 700,
        episode_id: "ep_1",
        attributes: { hostname: "old-key-host" },
      },
      { type: "tool_call", id: "t1", parent_id: "a1", tool_name: "hold_slot", started_at: at(100), latency_ms: 50 },
      { type: "suspend", id: "s1", parent_id: "a1", wait_id: "apr_1", wait_for: "approval", started_at: at(600) },
      {
        type: "resume",
        id: "r1",
        wait_id: "apr_1",
        reason: "approved",
        started_at: at(600 + 2 * H),
        episode_id: "ep_2",
        attributes: {
          "host.name": "worker-3",
          host: "ignored-old-key",
          "process.pid": 5307,
          "viewport.durable.workflow_id": "wf_1",
          "viewport.durable.step_id": "deposit",
          "viewport.durable.recovery": true,
        },
      },
      { type: "agent", id: "a2", name: "booking", started_at: at(2 * H + 610), latency_ms: 300, episode_id: "ep_2" },
      {
        type: "tool_call",
        id: "t2",
        parent_id: "a2",
        tool_name: "charge",
        started_at: at(2 * H + 700),
        latency_ms: 100,
      },
      {
        type: "suspend",
        id: "s2",
        parent_id: "a2",
        wait_id: "timer-1",
        wait_for: "timer",
        started_at: at(2 * H + 900),
      },
    ],
  };

  it("collapses a suspend and its resume into one gap, and separates active from elapsed time", () => {
    const tl = buildTimeline(stitched);
    expect(shape(tl.rows)).toEqual([
      "# ep_1",
      "agent:a1",
      "  tool_call:t1",
      "  ~ apr_1",
      "# ep_2",
      "agent:a2",
      "  tool_call:t2",
      "  ~ timer-1",
    ]);
    const [g1, g2] = tl.gaps;
    expect(g1).toMatchObject({ duration: 2 * H, open: false, resume: { reason: "approved" } });
    expect(g2).toMatchObject({ open: true, duration: 10 }); // an open wait runs to the last event end
    expect(tl.summary.suspendedMs).toBe(2 * H + 10);
    expect(tl.summary.activeMs).toBe(tl.summary.elapsedMs - 2 * H - 10);
    const t2 = events(tl.rows).find((r) => r.key === "t2");
    expect(t2?.activeAt).toBe(700 - 600 + 600);
    expect(t2?.at).toBe(2 * H + 700);
  });

  it("names episodes in order with where they ran, inheriting the episode from parents", () => {
    const tl = buildTimeline(stitched);
    expect(tl.episodes.map((e) => [e.id, e.n, e.events])).toEqual([
      ["ep_1", 1, 3],
      ["ep_2", 2, 4],
    ]);
    expect(tl.episodes[0]?.where).toEqual([["host", "old-key-host"]]);
    expect(tl.episodes[1]?.where).toEqual([
      ["host", "worker-3"],
      ["pid", "5307"],
      ["workflow", "wf_1"],
      ["step", "deposit"],
      ["recovered", "yes"],
    ]);
    expect(events(tl.rows).find((r) => r.key === "t1")?.episode).toBe("ep_1");
  });

  it("names who decided from the approval that ended the wait, not from the resume", () => {
    const tl = buildTimeline({
      started_at: T0,
      events: [
        { type: "approval", id: "p", approval_id: "apr_1", status: "pending", started_at: at(5) },
        { type: "suspend", id: "s", wait_id: "apr_1", wait_for: "approval", started_at: at(10) },
        {
          type: "approval",
          id: "d",
          approval_id: "apr_1",
          status: "denied",
          decided_by: "slack:U1",
          started_at: at(40),
        },
        { type: "resume", id: "r", wait_id: "apr_1", started_at: at(50) },
        { type: "suspend", id: "t", wait_id: "timer-1", wait_for: "timer", started_at: at(60) },
        { type: "resume", id: "u", wait_id: "timer-1", reason: "advance 24h", started_at: at(90) },
      ],
    });
    expect(tl.gaps[0]?.approval).toMatchObject({ id: "d", status: "denied", decided_by: "slack:U1" });
    expect(tl.gaps[1]?.approval).toBeUndefined();
    expect(tl.gaps[1]?.resume?.reason).toBe("advance 24h");
  });

  it("pairs by wait_id, falls back to the next resume, and uses waited_ms when the resume has no time", () => {
    const tl = buildTimeline({
      started_at: T0,
      events: [
        { type: "suspend", id: "s", wait_id: "w1", started_at: at(0) },
        { type: "resume", id: "other", wait_id: "w2", started_at: at(10) },
        { type: "resume", id: "r", wait_id: "w1", started_at: at(50) },
        { type: "suspend", id: "s2", started_at: at(60) },
        { type: "resume", id: "r2", waited_ms: 30 },
      ],
    });
    expect(tl.gaps.map((g) => [g.key, g.resume?.id, g.duration])).toEqual([
      ["s", "r", 50],
      ["s2", "r2", 30],
    ]);
    expect(events(tl.rows).map((r) => r.key)).toEqual(["other"]);
  });

  it("reads episode_id from attributes for older writers", () => {
    expect(episodeOf({ type: "x", attributes: { episode_id: "ep" } })).toBe("ep");
    expect(episodeOf({ type: "x", episode_id: "top", attributes: { episode_id: "attr" } })).toBe("top");
    expect(episodeOf({ type: "x" })).toBeUndefined();
  });
});

describe("buildTimeline: simulated time", () => {
  const sim: Trajectory = {
    started_at: T0,
    attributes: { "viewport.evals.clock": "simulated" },
    events: [
      { type: "tool_call", id: "a", tool_name: "x", started_at: at(0), attributes: { "viewport.evals.wall_ms": 3 } },
      {
        type: "tool_call",
        id: "b",
        tool_name: "y",
        started_at: at(2 * 86_400_000),
        attributes: { "viewport.evals.wall_ms": 9 },
      },
    ],
  };

  it("shows virtual time by default and wall time on request", () => {
    const v = buildTimeline(sim);
    expect([v.simulated, v.hasWall, v.mode]).toEqual([true, true, "virtual"]);
    expect(events(v.rows).map((r) => r.at)).toEqual([0, 2 * 86_400_000]);
    const w = buildTimeline(sim, { mode: "wall" });
    expect(w.mode).toBe("wall");
    expect(events(w.rows).map((r) => r.at)).toEqual([3, 9]);
  });

  it("stays on virtual time when there are no wall times", () => {
    const tl = buildTimeline({ events: [{ type: "x", id: "a" }] }, { mode: "wall" });
    expect([tl.simulated, tl.hasWall, tl.mode]).toEqual([false, false, "virtual"]);
  });
});

describe("helpers", () => {
  it("maps event types to categories", () => {
    expect(
      [
        "agent",
        "model_call",
        "tool_call",
        "approval",
        "skill_load",
        "skill_unload",
        "context_assembly",
        "world_change",
        "world_fault",
        "message",
        "handoff",
        "suspend",
        "resume",
        "?",
      ].map(categoryOf),
    ).toEqual([
      "agent",
      "model",
      "tool",
      "approval",
      "skill",
      "skill",
      "context",
      "world",
      "world",
      "message",
      "handoff",
      "suspend",
      "resume",
      "generic",
    ]);
  });

  it("lists ancestors nearest first and survives cycles", () => {
    expect(ancestorsOf(failing, "w1")).toEqual(["t2", "a"]);
    expect(
      ancestorsOf(
        {
          events: [
            { type: "x", id: "a", parent_id: "b" },
            { type: "x", id: "b", parent_id: "a" },
          ],
        },
        "a",
      ),
    ).toEqual(["b", "a"]);
  });

  it("hides rows under a collapsed event, keeping episode bands", () => {
    const rows = buildTimeline(failing, {
      invariants: [{ name: "n", passed: false, message: "", violations: [{ event: 2, message: "" }] }],
    }).rows;
    expect(shape(hideCollapsed(rows, new Set(["t2"])))).toEqual([
      "agent:a",
      "  model_call:m1",
      "  tool_call:t1",
      "  tool_call:t2",
      "  message:msg",
    ]);
    expect(hideCollapsed(rows, new Set(["a"]))).toHaveLength(1);
  });
});

describe("describeEvent", () => {
  it("writes one-line text per event type", () => {
    const d = (e: TrajectoryEvent) => describeEvent(e, categoryOf(e.type));
    expect(
      d({
        type: "tool_call",
        tool_name: "issue_refund",
        args: { order_id: "A-1", amount: 900 },
        result: { refund_id: "R-1" },
      }),
    ).toMatchObject({
      kind: "tool",
      name: "issue_refund",
      detail: '{ order_id: "A-1", amount: 900 }  → { refund_id: "R-1" }',
    });
    expect(
      d({ type: "tool_call", tool_name: "x", error: { type: "Timeout", message: "took too long" } }),
    ).toMatchObject({ tone: "danger", badge: "error", detail: "Timeout: took too long" });
    expect(
      d({
        type: "model_call",
        model: "m",
        usage: { input_tokens: 812, output_tokens: 64, cost_usd: 0.0034 },
        finish_reason: "tool_use",
      }),
    ).toMatchObject({
      detail: "812 in / 64 out · finish tool_use",
      metrics: ["$0.0034"],
    });
    expect(
      d({ type: "approval", tool_name: "send", decision: "ask", status: "denied", decided_by: "slack:U1" }),
    ).toMatchObject({ tone: "danger", badge: "denied", detail: "Policy: ask a human · denied by slack:U1" });
    expect(d({ type: "approval", tool_name: "send", decision: "ask", status: "pending" })).toMatchObject({
      tone: "warning",
      badge: "pending",
      detail: "Policy: ask a human · pending",
    });
    expect(
      d({ type: "approval", tool_name: "send", decision: "allow", status: "approved", decided_by: "handler" }),
    ).toMatchObject({ tone: "success", badge: "approved", detail: "Policy: allowed · approved by handler" });
    // Decisions outside allow / ask / deny are shown as given.
    expect(d({ type: "approval", tool_name: "send", decision: "approved", status: "approved" })).toMatchObject({
      detail: "Policy: approved · approved",
    });
    // `allowed` means the policy let it through with no human: never shown as "approved", not a failure either.
    expect(d({ type: "approval", tool_name: "send", decision: "allow", status: "allowed" })).toMatchObject({
      tone: "success",
      badge: "allowed (no human)",
      detail: "Policy: allowed · allowed (no human)",
    });
    expect(d({ type: "approval", tool_name: "send", decision: "deny", status: "denied" })).toMatchObject({
      detail: "Policy: denied · denied",
    });
    expect(d({ type: "approval", tool_name: "send", decision: "ask", status: "expired" })).toMatchObject({
      tone: "danger",
      badge: "expired",
    });
    expect(d({ type: "approval", tool_name: "send", decision: "ask", status: "canceled" })).toMatchObject({
      tone: "default",
      badge: "cancelled",
      detail: "Policy: ask a human · cancelled",
    });
    expect(
      d({ type: "skill_load", skill: "refunds", tools: ["a", "b"], tokens: 412, via: "model", status: "rejected" }),
    ).toMatchObject({ detail: "2 tools bound · 412 tokens · via model", badge: "rejected" });
    expect(d({ type: "skill_unload", skill: "refunds", reason: "budget" })).toMatchObject({
      kind: "skill unload",
      detail: "budget",
    });
    expect(d({ type: "context_assembly", tokens: 1184, budget: 8000 })).toMatchObject({
      detail: "1,184 tokens of 8,000",
    });
    expect(
      d({
        type: "world_change",
        world: "payments",
        changes: [{ op: "replace", path: "$.charges['ch_1'].status", before: "paid", after: "refunded" }],
      }),
    ).toMatchObject({
      detail: 'charges[\'ch_1\'].status "paid" → "refunded"',
    });
    expect(d({ type: "world_fault", world: "shop", error: { type: "KeyError", message: "x" } })).toMatchObject({
      badge: "fault",
      tone: "danger",
    });
    expect(d({ type: "message", role: "assistant", content: "hi" })).toMatchObject({
      name: "assistant",
      detail: '"hi"',
    });
    expect(d({ type: "message", role: "user", content: [{ type: "text" }] })).toMatchObject({
      detail: '[{ type: "text" }]',
    });
    expect(d({ type: "handoff", from_agent: "triage", to_agent: "support" })).toMatchObject({
      name: "triage → support",
    });
    expect(d({ type: "resume", reason: "approved" })).toMatchObject({ kind: "resume", name: "approved" });
    expect(d({ type: "vendor.span", id: "x", payload: { a: 1 } })).toMatchObject({
      kind: "event",
      name: "vendor.span",
      detail: "{ payload: { a: 1 } }",
    });
    expect(d({ type: "agent", name: "support" })).toMatchObject({ kind: "agent", name: "support" });
  });

  it("never shows a truncated value as complete", () => {
    const d = (e: TrajectoryEvent) => describeEvent(e, categoryOf(e.type));
    const kept = d({
      type: "tool_call",
      tool_name: "Bash",
      args: { command: "ls" },
      result: "PASS a\nPASS b",
      truncated: true,
      truncated_digests: { result: "sha256:ab" },
    });
    expect(kept.detail).toContain("… [result truncated]");
    expect(kept).toMatchObject({ badge: "truncated", tone: "warning" });
    const dropped = d({
      type: "tool_call",
      tool_name: "Write",
      args: {},
      result: null,
      truncated: true,
      truncated_digests: { args: "sha256:1", result: "sha256:2" },
    });
    expect(dropped.detail).toBe("args not shown, too large  → result not shown, too large");
    const err = d({
      type: "tool_call",
      tool_name: "Bash",
      error: { type: "exit_1", message: "lint…" },
      truncated: true,
      truncated_digests: { "error.message": "sha256:3" },
    });
    expect(err.detail).toContain("[truncated: error.message]");
    expect(err.badge).toBe("error");
    const msg = d({
      type: "message",
      role: "assistant",
      content: "",
      truncated: true,
      truncated_digests: { content: "sha256:4" },
    });
    expect(msg.detail).toBe("content not shown, too large");
    expect(d({ type: "model_call", truncated: true })).toMatchObject({ badge: "truncated" });
  });

  it("formats world paths, changes and invariant messages", () => {
    expect(worldPath("$.refunds['R-1']")).toBe("refunds['R-1']");
    expect(worldPath("$")).toBe("$");
    expect(describeChange({ op: "add", path: "$.a" })).toBe("a added");
    expect(describeChange({ op: "remove", path: "$.a" })).toBe("a removed");
    expect(violationMessage("one refund", 'invariant "one refund": events[3] is number 2')).toBe(
      "events[3] is number 2",
    );
    expect(violationMessage("one refund", 'invariant "one refund" failed at event 12')).toBe("at event 12");
    expect(violationMessage("x", "events[3] (turn 0) bad")).toBe("events[3] (turn 0) bad");
  });
});

describe("truncation markers", () => {
  it("reads dotted paths, kept prefixes and placeholders", () => {
    const e: TrajectoryEvent = {
      type: "tool_call",
      args: {},
      result: "PASS",
      error: { type: "x", message: "" },
      input_messages: [{ content: "abc" }],
      truncated: true,
      truncated_digests: {
        args: "sha256:a",
        result: "sha256:b",
        "error.message": "sha256:c",
        "input_messages.0.content": "sha256:d",
        bad: 3,
      },
    };
    expect(truncationsOf(e)).toEqual([
      { path: "args", digest: "sha256:a", kept: {}, empty: true },
      { path: "result", digest: "sha256:b", kept: "PASS", empty: false },
      { path: "error.message", digest: "sha256:c", kept: "", empty: true },
      { path: "input_messages.0.content", digest: "sha256:d", kept: "abc", empty: false },
    ]);
    expect(atPath({ a: [{ b: 1 }] }, "a.0.b")).toBe(1);
    expect(atPath({ a: 1 }, "a.b")).toBeUndefined();
    expect(truncationsOf({ type: "x", truncated_digests: { a: "s" } })).toEqual([]);
    expect(truncationsOf({ type: "x", truncated: true, truncated_digests: ["a"] })).toEqual([]);
    expect(isTruncated({ type: "x", truncated: true })).toBe(true);
  });
});
