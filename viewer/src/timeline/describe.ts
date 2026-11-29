/** One-line text for a timeline row, per event type. Pure; rendered through <Visible>. */
import type {
  AgentEvent,
  ApprovalEvent,
  HandoffEvent,
  MessageEvent,
  ModelCallEvent,
  SkillLoadEvent,
  ToolCallEvent,
  TrajectoryEvent,
  WorldChange,
  WorldChangeEvent,
} from "../contract/types.js";
import { formatCost, formatTokens, preview } from "../text/format.js";
import type { Category } from "./build.js";
import { isTruncated, truncationsOf } from "./truncation.js";

/**
 * What the policy decided before anyone was asked, as a reader-facing label. The vocabulary is `allow`, `ask` and
 * `deny`; any other value is shown as given.
 */
export function policyLabel(decision: string | undefined): string {
  if (!decision) return "";
  switch (decision) {
    case "ask":
      return "Policy: ask a human";
    case "allow":
      return "Policy: allowed";
    case "deny":
      return "Policy: denied";
    default:
      return `Policy: ${decision}`;
  }
}

/**
 * The approval's outcome: `pending`, `approved` (a human said yes), `allowed (no human)` (policy allowed it, nobody
 * was asked), `denied`, `expired` or `cancelled`; other values pass through.
 */
export function approvalStatus(status: string | undefined): string {
  if (!status) return "";
  switch (status.toLowerCase()) {
    case "allowed":
    case "allow":
      return ALLOWED_NO_HUMAN;
    case "deny":
    case "rejected":
      return "denied";
    case "timeout":
    case "timed_out":
      return "expired";
    case "canceled":
    case "cancel":
      return "cancelled";
    default:
      return status.toLowerCase();
  }
}

export const ALLOWED_NO_HUMAN = "allowed (no human)";

/** True when the approval let the action run, by a human (`approved`) or by policy (`allowed`). */
export const approvalLetThrough = (status: string | undefined): boolean => {
  const s = approvalStatus(status);
  return s === "approved" || s === ALLOWED_NO_HUMAN;
};

export interface RowText {
  /** Small kind label before the name: `tool`, `model call`, `world`. */
  kind: string;
  name: string;
  /** Mono detail: args and result, usage, changes. */
  detail: string;
  /** Right-aligned metrics. */
  metrics: string[];
  /** Overall tone of the row. */
  tone: "default" | "danger" | "warning" | "success";
  /** Short status word shown as a badge (`denied`, `error`, `rejected`). */
  badge?: string;
}

/** `$.refunds['R-1002']` reads as `refunds['R-1002']`. */
export const worldPath = (path: string): string => path.replace(/^\$\.?/, "") || "$";

export function describeChange(c: Pick<WorldChange, "op" | "path" | "before" | "after">, width = 28): string {
  const p = worldPath(c.path);
  if (c.op === "add") return `${p} added`;
  if (c.op === "remove") return `${p} removed`;
  return `${p} ${preview(c.before, width)} → ${preview(c.after, width)}`;
}

const hasError = (e: TrajectoryEvent): boolean => e.error !== undefined && e.error !== null;

const errorText = (e: TrajectoryEvent): string => {
  const err = e.error as { type?: unknown; message?: unknown } | null | undefined;
  if (!err) return "";
  const t = typeof err.type === "string" ? err.type : "error";
  const m = typeof err.message === "string" ? err.message : "";
  return m ? `${t}: ${m}` : t;
};

/** Row text, marked when any field arrived truncated: a cut value never reads as complete. */
export function describeEvent(e: TrajectoryEvent, category: Category): RowText {
  const cut = truncationsOf(e);
  const text = describeInner(e, category, new Map(cut.map((t) => [t.path, t.empty])));
  if (cut.length === 0 && !isTruncated(e)) return text;
  // Paths the row text does not already mark (anything but args, result, content) are listed after the detail.
  const other = cut.map((t) => t.path).filter((p) => !ROW_PLACED.has(p));
  const out: RowText = { ...text };
  if (other.length) out.detail = `${text.detail} [truncated: ${other.join(", ")}]`.trim();
  if (!out.badge) {
    out.badge = "truncated";
    if (out.tone === "default") out.tone = "warning";
  }
  return out;
}

const ROW_PLACED = new Set(["args", "result", "content"]);

function describeInner(e: TrajectoryEvent, category: Category, cut: Map<string, boolean>): RowText {
  const shown = (field: string, value: unknown, width: number, prefix = ""): string => {
    if (!cut.has(field)) return value === undefined ? "" : `${prefix}${preview(value, width)}`;
    if (cut.get(field)) return `${prefix}${field} not shown, too large`;
    return `${prefix}${preview(value, width)}… [${field} truncated]`;
  };
  const err = hasError(e);
  const base: RowText = { kind: e.type, name: "", detail: "", metrics: [], tone: err ? "danger" : "default" };
  if (err) base.badge = "error";
  switch (category) {
    case "agent": {
      const a = e as AgentEvent;
      return { ...base, kind: "agent", name: String(a.name ?? "agent"), detail: err ? errorText(e) : "" };
    }
    case "model": {
      const m = e as ModelCallEvent;
      const u = m.usage ?? {};
      const usage =
        u.input_tokens !== undefined || u.output_tokens !== undefined
          ? `${formatTokens(u.input_tokens ?? 0)} in / ${formatTokens(u.output_tokens ?? 0)} out`
          : "";
      const extra = [usage, m.finish_reason ? `finish ${m.finish_reason}` : ""].filter(Boolean).join(" · ");
      const metrics = u.cost_usd !== undefined && u.cost_usd !== null ? [formatCost(u.cost_usd)] : [];
      return { ...base, kind: "model call", name: m.model ?? "model", detail: err ? errorText(e) : extra, metrics };
    }
    case "tool": {
      const t = e as ToolCallEvent;
      const args = shown("args", t.args, 60);
      const result = err ? errorText(e) : shown("result", t.result, 48, "→ ");
      return { ...base, kind: "tool", name: t.tool_name ?? "tool", detail: [args, result].filter(Boolean).join("  ") };
    }
    case "approval": {
      const a = e as ApprovalEvent;
      const status = approvalStatus(a.status);
      const tone = approvalLetThrough(status)
        ? "success"
        : status === "denied" || status === "expired"
          ? "danger"
          : status === "pending"
            ? "warning"
            : "default";
      const policy = policyLabel(a.decision);
      const by = a.decided_by ? `by ${a.decided_by}` : "";
      const detail = [policy, status ? [status, by].filter(Boolean).join(" ") : by, a.reason ? `"${a.reason}"` : ""]
        .filter(Boolean)
        .join(" · ");
      const out: RowText = {
        ...base,
        kind: "approval",
        name: a.tool_name ?? a.approval_id ?? "approval",
        detail,
        tone,
      };
      if (status) out.badge = status;
      return out;
    }
    case "skill": {
      const s = e as SkillLoadEvent;
      if (e.type === "skill_unload")
        return {
          ...base,
          kind: "skill unload",
          name: String(s.skill ?? ""),
          detail: typeof e.reason === "string" ? e.reason : "",
        };
      const parts = [
        s.tools?.length ? `${s.tools.length} ${s.tools.length === 1 ? "tool" : "tools"} bound` : "",
        s.tokens !== undefined ? `${formatTokens(s.tokens)} tokens` : "",
        s.via ? `via ${s.via}` : "",
      ].filter(Boolean);
      const out: RowText = { ...base, kind: "skill load", name: String(s.skill ?? ""), detail: parts.join(" · ") };
      if (s.status === "rejected") {
        out.badge = "rejected";
        out.tone = "warning";
      }
      return out;
    }
    case "context": {
      const tokens = typeof e.tokens === "number" ? `${formatTokens(e.tokens)} tokens` : "";
      const budget = typeof e.budget === "number" ? ` of ${formatTokens(e.budget)}` : "";
      return { ...base, kind: "context", name: "assembly", detail: `${tokens}${budget}` };
    }
    case "world": {
      if (e.type === "world_fault")
        return {
          ...base,
          kind: "world fault",
          name: String(e.world ?? ""),
          detail: errorText(e),
          tone: "danger",
          badge: "fault",
        };
      const w = e as WorldChangeEvent;
      const changes = Array.isArray(w.changes) ? w.changes : [];
      return {
        ...base,
        kind: "world",
        name: String(w.world ?? ""),
        detail: changes.map((c) => describeChange(c)).join("; "),
      };
    }
    case "message": {
      const m = e as MessageEvent;
      const content = cut.has("content")
        ? shown("content", m.content, 80)
        : typeof m.content === "string"
          ? `"${m.content}"`
          : preview(m.content, 80);
      return { ...base, kind: "message", name: String(m.role ?? ""), detail: content };
    }
    case "handoff": {
      const h = e as HandoffEvent;
      return { ...base, kind: "handoff", name: `${h.from_agent ?? "?"} → ${h.to_agent ?? "?"}`, detail: "" };
    }
    case "resume":
      return { ...base, kind: "resume", name: typeof e.reason === "string" ? e.reason : "", detail: "" };
    default: {
      const { type, id, parent_id, turn, step, started_at, latency_ms, attributes, ...rest } = e;
      void id;
      void parent_id;
      void turn;
      void step;
      void started_at;
      void latency_ms;
      void attributes;
      return { ...base, kind: "event", name: type, detail: Object.keys(rest).length ? preview(rest, 80) : "" };
    }
  }
}

/** An invariant message without the `invariant "<name>": ` prefix the writer adds, since the UI shows the name. */
export function violationMessage(name: string, message: string): string {
  const prefix = `invariant ${JSON.stringify(name)}`;
  if (!message.startsWith(prefix)) return message;
  return message
    .slice(prefix.length)
    .replace(/^:\s*/, "")
    .replace(/^ failed\s*/, "");
}
