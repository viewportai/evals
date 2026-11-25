/**
 * Compiled `invariant/v1` selectors. `base` is the loose kind test (event type and tool name) used to pick the
 * nearest candidate; `status` is the full tri-state test; `explain` says why an event the base picks does not match.
 */
import { type CompiledMatcher, compileMatcher, type MatchStatus } from "@viewportai/core";
import { failures, msg } from "../messages.js";
import { approvalStatus as statusOf } from "../trajectory.js";
import type { Selector } from "./types.js";

type ToolPattern = string | readonly string[];

import { SELECTOR_OPERATORS } from "./validate.js";

type Doc = Record<string, unknown>;

/** An approval's status (shared with `approvals` and `gated`): `status`, else the decision (`allow` is `allowed`). */
export const approvalStatus = (e: Doc): string => statusOf(e as { status?: string; decision?: string });

export interface CompiledSelector {
  readonly kind: "tool" | "approval" | "event";
  base(e: Doc): boolean;
  status(e: Doc): MatchStatus;
  /** Undefined when the event matches; else why not (for an event `base` picks). */
  explain(e: Doc): string | undefined;
}

/** A name is a glob when it has `*`, `?`, `[` or `\`; otherwise it must be equal. */
function names(p: ToolPattern): CompiledMatcher {
  const one = (x: string) => (/[*?[\\]/.test(x) ? { glob: x } : { equals: x });
  const list = typeof p === "string" ? [p] : [...p];
  return compileMatcher(list.length === 1 ? one(list[0] as string) : { any_of: list.map(one) });
}

const compile = (spec: unknown, at: string) => compileMatcher(spec, { at, operators: SELECTOR_OPERATORS });

const nameOk = (m: CompiledMatcher | undefined, e: Doc): boolean =>
  m === undefined || (typeof e.tool_name === "string" && m.match(e.tool_name).passed);

export function compileSelector(s: Selector): CompiledSelector {
  if ("tool" in s) {
    const tool = names(s.tool);
    const args = s.args === undefined ? undefined : compile(s.args, "args");
    const ok = s.ok;
    const base = (e: Doc) => e.type === "tool_call" && nameOk(tool, e);
    const okFails = (e: Doc) => ok !== undefined && (e.error === undefined || e.error === null) !== ok;
    const argsOf = (e: Doc) => (e.args === undefined || e.args === null ? {} : e.args);
    return {
      kind: "tool",
      base,
      status: (e) => (!base(e) || okFails(e) ? "fail" : args ? args.match(argsOf(e)).status : "pass"),
      explain: (e) => {
        if (okFails(e)) return msg(ok ? "invariants.part.reason.failed" : "invariants.part.reason.succeeded");
        if (!args) return undefined;
        const r = args.match(argsOf(e));
        return r.passed ? undefined : failures("args", r.failures);
      },
    };
  }
  if ("approval" in s) {
    const tool = s.approval.tool === undefined ? undefined : names(s.approval.tool);
    const want = s.approval.status;
    const statuses = want === undefined ? undefined : typeof want === "string" ? [want] : [...want];
    const base = (e: Doc) => e.type === "approval" && nameOk(tool, e);
    const statusFails = (e: Doc) => statuses !== undefined && !(statuses as string[]).includes(approvalStatus(e));
    return {
      kind: "approval",
      base,
      status: (e) => (base(e) && !statusFails(e) ? "pass" : "fail"),
      explain: (e) =>
        statusFails(e) ? msg("invariants.part.reason.status", { status: approvalStatus(e) }) : undefined,
    };
  }
  const where = s.where === undefined ? undefined : compile(s.where, "where");
  const base = (e: Doc) => e.type === s.event;
  return {
    kind: "event",
    base,
    status: (e) => (!base(e) ? "fail" : where ? where.match(e).status : "pass"),
    explain: (e) => {
      if (!where) return undefined;
      const r = where.match(e);
      return r.passed ? undefined : failures("where", r.failures);
    },
  };
}
