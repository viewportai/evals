/** Invariants, Assertions and Diff tabs. */
import { RiArrowRightLine } from "@remixicon/react";
import type { ReactNode } from "react";
import type {
  Assertion,
  DiffStep,
  InvariantResult,
  NumberDelta,
  ToolCallEvent,
  Trajectory,
  TrajectoryDiffFile,
} from "../contract/types.js";
import { formatCost, formatDelta, formatDuration, formatInt, formatTokens, preview, shortId } from "../text/format.js";
import { violationMessage } from "../timeline/describe.js";
import { JsonView } from "./JsonView.js";
import { cn, Notice, ResultIcon, Visible } from "./ui.js";

/** Renders a link that shows the event at a file position in the timeline. */
export type EventLinkRenderer = (position: number, children: ReactNode) => ReactNode;

/** `events[3] issue_refund`: how an event position reads, with its tool or type when the trajectory is known. */
export function eventLabel(position: number, trajectory: Trajectory | undefined): string {
  const e = trajectory?.events[position];
  if (!e) return `events[${position}]`;
  const name = e.type === "tool_call" ? String((e as ToolCallEvent).tool_name) : e.type;
  return `events[${position}] ${name}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Invariants

export interface InvariantResultsProps {
  results: readonly InvariantResult[];
  /** The attempt's trajectory, to name the offending events. */
  trajectory?: Trajectory;
  renderEventLink?: EventLinkRenderer;
  className?: string;
}

export function InvariantResults({ results, trajectory, renderEventLink, className }: InvariantResultsProps) {
  if (results.length === 0) return <Notice title="No invariants">This case declares no expect.invariants.</Notice>;
  const failed = results.filter((r) => !r.passed);
  const ordered = [...failed, ...results.filter((r) => r.passed)];
  return (
    <div className={cn("space-y-3", className)}>
      <p className="text-[13px] text-muted">
        {failed.length === 0 ? (
          <span className="text-success-ink">All {results.length} invariants held.</span>
        ) : (
          <>
            <span className="font-medium text-danger-ink">{failed.length} failed</span>,{" "}
            {results.length - failed.length} of {results.length} held.
          </>
        )}
      </p>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
        {ordered.map((r) => {
          const violations = Array.isArray(r.violations) ? r.violations : [];
          return (
            <li key={r.name} className={cn("flex gap-3 px-3 py-3", !r.passed && "bg-danger-soft/40")}>
              <ResultIcon status={r.passed} className="mt-0.5" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="flex flex-wrap items-baseline gap-x-2">
                  <Visible text={r.name} className="font-medium text-ink" />
                  <span className={cn("text-xs", r.passed ? "text-success-ink" : "text-danger-ink")}>
                    {r.passed ? "held" : violations.length > 1 ? `${violations.length} violations` : "failed"}
                  </span>
                </p>
                {r.passed || violations.length === 0 ? (
                  <p className="font-mono text-[12px] leading-5 text-muted [overflow-wrap:anywhere]">
                    <Visible text={r.message} multiline className="whitespace-pre-wrap" />
                  </p>
                ) : (
                  <ol className="space-y-2">
                    {violations.map((v, i) => {
                      const where = [
                        v.turn !== undefined ? `turn ${v.turn}` : "",
                        v.step !== undefined ? `step ${v.step}` : "",
                      ]
                        .filter(Boolean)
                        .join(", ");
                      return (
                        <li key={`${v.event}-${i}`} className="space-y-0.5">
                          <p className="font-mono text-[12px] leading-5 text-ink [overflow-wrap:anywhere]">
                            <Visible
                              text={violationMessage(r.name, v.message)}
                              multiline
                              className="whitespace-pre-wrap"
                            />
                          </p>
                          <p className="flex flex-wrap gap-x-3 text-xs text-muted">
                            <span className="font-mono text-[11.5px]">{eventLabel(v.event, trajectory)}</span>
                            {where ? <span>{where}</span> : null}
                            {renderEventLink ? renderEventLink(v.event, "Show in timeline") : null}
                          </p>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Assertions

export interface AssertionsProps {
  assertions: readonly Assertion[];
  className?: string;
}

export function Assertions({ assertions, className }: AssertionsProps) {
  if (assertions.length === 0) return <Notice title="No assertions">This attempt recorded no named results.</Notice>;
  const passed = assertions.filter((a) => a.passed).length;
  return (
    <div className={cn("space-y-3", className)}>
      <p className="text-[13px] text-muted">
        {passed} of {assertions.length} passed
      </p>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
        {assertions.map((a, i) => {
          const hasDetail = a.expected !== undefined || a.actual !== undefined;
          return (
            <li key={`${a.name}-${i}`} className={cn("px-3 py-2.5", !a.passed && "bg-danger-soft/40")}>
              <div className="flex gap-3">
                <ResultIcon status={a.passed} className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                    <Visible
                      text={a.name}
                      className="font-mono text-[12.5px] font-medium text-ink [overflow-wrap:anywhere]"
                    />
                    {a.score !== undefined ? (
                      <span className="text-xs text-muted">score {a.score.toFixed(2)}</span>
                    ) : null}
                  </p>
                  {a.message ? (
                    <p className="mt-0.5 text-[13px] leading-5 text-muted [overflow-wrap:anywhere]">
                      <Visible text={a.message} multiline />
                    </p>
                  ) : null}
                  {hasDetail ? (
                    <details className="mt-1.5">
                      <summary className="cursor-pointer select-none text-xs text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40">
                        Expected and actual
                      </summary>
                      <div className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2">
                        <div>
                          <p className="mb-1 text-[11px] font-medium text-muted">Expected</p>
                          <JsonView value={a.expected ?? null} maxLines={30} />
                        </div>
                        <div>
                          <p className="mb-1 text-[11px] font-medium text-muted">Actual</p>
                          <JsonView value={a.actual ?? null} maxLines={30} />
                        </div>
                      </div>
                    </details>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Trajectory diff

export interface TrajectoryDiffProps {
  diff: TrajectoryDiffFile;
  /** This attempt's trajectory: the candidate side's args come from its tool_call events. */
  trajectory?: Trajectory;
  renderEventLink?: EventLinkRenderer;
  className?: string;
}

type DeltaKey = keyof TrajectoryDiffFile["deltas"];
const DELTAS: Array<[DeltaKey, string, (n: number) => string]> = [
  ["model_calls", "Model calls", formatInt],
  ["tokens", "Tokens", formatTokens],
  ["cost_usd", "Cost", formatCost],
  ["latency_ms", "Latency", formatDuration],
];

const STEP = {
  same: { glyph: "=", label: "same", cls: "text-muted", row: "" },
  changed: { glyph: "~", label: "changed", cls: "text-warning-ink", row: "bg-warning-soft/40" },
  added: { glyph: "+", label: "added", cls: "text-success-ink", row: "bg-success-soft/40" },
  removed: { glyph: "−", label: "removed", cls: "text-danger-ink", row: "bg-danger-soft/40" },
} as const;

/** All four deltas: lower is better (fewer calls, tokens, dollars, milliseconds). */
function DeltaCard({ label, d, fmt }: { label: string; d: NumberDelta; fmt: (n: number) => string }) {
  const delta = formatDelta(d.baseline, d.candidate, fmt);
  return (
    <div className="min-w-0 rounded-lg border border-border bg-surface px-3 py-2.5">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1 flex flex-wrap items-baseline gap-x-1.5 font-mono text-[13px] tabular-nums">
        <span className="text-muted">{d.baseline === null ? "-" : fmt(d.baseline)}</span>
        <RiArrowRightLine aria-label="to" size={12} className="self-center text-faint" />
        <span className="text-ink">{d.candidate === null ? "-" : fmt(d.candidate)}</span>
      </p>
      <p
        className={cn(
          "mt-0.5 font-mono text-[11.5px]",
          delta.direction === "up" ? "text-danger-ink" : delta.direction === "down" ? "text-success-ink" : "text-muted",
        )}
      >
        {delta.text}
      </p>
    </div>
  );
}

function Side({
  tool,
  position,
  args,
  link,
}: {
  tool: string;
  position: number | undefined;
  args?: unknown;
  link?: ReactNode;
}) {
  if (position === undefined) return <span className="text-faint">-</span>;
  return (
    <span className="block min-w-0">
      <Visible text={tool} className="font-mono text-[12.5px] font-medium text-ink" />
      {args !== undefined ? (
        <Visible
          text={` ${preview(args, 64)}`}
          className="font-mono text-[11.5px] text-muted [overflow-wrap:anywhere]"
        />
      ) : null}
      <span className="ml-2 font-mono text-[11px] text-faint">#{position}</span>
      {link ? <span className="ml-2 text-xs">{link}</span> : null}
    </span>
  );
}

/** `imported:langfuse:tr_8f2a` reads as "langfuse trace tr_8f2a"; a fixture path or keyword is shown as written. */
export function sourceLabel(source: string | undefined): string | undefined {
  if (!source) return undefined;
  const m = /^imported:([^:]+):(.+)$/.exec(source);
  return m ? `${m[1]} trace ${m[2]}` : source;
}

export function TrajectoryDiff({ diff, trajectory, renderEventLink, className }: TrajectoryDiffProps) {
  const steps = Array.isArray(diff.steps) ? diff.steps : [];
  const counts: Record<DiffStep["op"], number> = { same: 0, changed: 0, added: 0, removed: 0 };
  for (const s of steps) if (s.op in counts) counts[s.op]++;
  const deltas = DELTAS.filter(([k]) => diff.deltas?.[k] !== undefined);
  const argsAt = (p: number | undefined): unknown => {
    if (p === undefined) return undefined;
    const e = trajectory?.events[p];
    return e?.type === "tool_call" ? (e as ToolCallEvent).args : undefined;
  };
  const source = sourceLabel(diff.baseline?.source);
  const baseId = diff.baseline?.trajectory;
  return (
    <div className={cn("space-y-5", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px]">
        <p className="min-w-0 text-muted">
          Baseline
          {source ? (
            <>
              {" "}
              from <Visible text={source} className="text-ink" />
            </>
          ) : null}
          {baseId ? (
            <span className="ml-1 font-mono text-[12px]" title={baseId}>
              {shortId(baseId, 10)}
            </span>
          ) : null}
          {" vs this attempt"}
        </p>
        <p className="flex flex-wrap gap-x-3 text-xs text-muted">
          {(["changed", "added", "removed", "same"] as const).map((k) => (
            <span key={k} className={counts[k] ? STEP[k].cls : undefined}>
              {counts[k]} {STEP[k].label}
            </span>
          ))}
        </p>
      </div>

      {deltas.length ? (
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {deltas.map(([k, label, fmt]) => (
            <DeltaCard key={k} label={label} d={diff.deltas[k] as NumberDelta} fmt={fmt} />
          ))}
        </div>
      ) : null}

      {diff.violations?.length ? (
        <Notice tone="danger" title="New invariant violations">
          <ul className="mt-1 space-y-1">
            {diff.violations.map((v, i) => (
              <li key={`${v.invariant}-${v.event}-${i}`} className="[overflow-wrap:anywhere]">
                <Visible text={v.invariant} className="font-medium text-ink" />
                {": "}
                <Visible text={violationMessage(v.invariant, v.message)} multiline className="whitespace-pre-wrap" />{" "}
                {renderEventLink ? renderEventLink(v.event, "Show in timeline") : null}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <section aria-label="Tool steps">
        {steps.length === 0 ? (
          <Notice title="No tool calls on either side" />
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-surface">
            <div
              aria-hidden="true"
              className="hidden grid-cols-[28px_minmax(0,1fr)_minmax(0,1fr)] gap-3 border-b border-border px-3 py-1.5 text-[11px] font-medium text-muted sm:grid"
            >
              <span />
              <span>Baseline</span>
              <span>This attempt</span>
            </div>
            <ol>
              {steps.map((s, i) => {
                const st = STEP[s.op] ?? STEP.same;
                return (
                  <li
                    key={`${s.op}-${s.baseline ?? "x"}-${s.candidate ?? "x"}-${i}`}
                    className={cn("border-t border-border px-3 py-2 first:border-t-0", st.row)}
                  >
                    <div className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 gap-y-1 sm:grid-cols-[28px_minmax(0,1fr)_minmax(0,1fr)]">
                      <span className={cn("font-mono text-[13px] font-medium", st.cls)}>
                        <span aria-hidden="true">{st.glyph}</span>
                        <span className="sr-only">{st.label}</span>
                      </span>
                      <div className="min-w-0">
                        <span className="mr-1 text-[11px] text-muted sm:hidden">Baseline </span>
                        <Side tool={s.tool} position={s.baseline} args={s.baseline_args} />
                      </div>
                      <div className="col-start-2 min-w-0 sm:col-start-auto">
                        <span className="mr-1 text-[11px] text-muted sm:hidden">This attempt </span>
                        <Side
                          tool={s.tool}
                          position={s.candidate}
                          args={argsAt(s.candidate)}
                          link={
                            s.candidate !== undefined && renderEventLink
                              ? renderEventLink(s.candidate, "Show")
                              : undefined
                          }
                        />
                      </div>
                    </div>
                    {s.args?.length ? (
                      <ul className="mt-1.5 space-y-0.5 pl-[40px] font-mono text-[11.5px]">
                        {s.args.map((a) => (
                          <li key={a.path} className="[overflow-wrap:anywhere]">
                            <Visible text={a.path.replace(/^\$\.?/, "") || "$"} className="text-ink" />{" "}
                            {a.op === "add" ? (
                              <span className="text-success-ink">added </span>
                            ) : (
                              <Visible
                                text={preview(a.before, 40)}
                                className="text-muted line-through decoration-danger/50"
                              />
                            )}
                            {a.op === "replace" ? <span className="text-faint"> → </span> : null}
                            {a.op === "remove" ? (
                              <span className="text-danger-ink"> removed</span>
                            ) : (
                              <Visible text={preview(a.after, 40)} className="text-ink" />
                            )}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </div>
        )}
      </section>

      {diff.output ? (
        <section aria-label="Output">
          <p className="mb-2 text-xs font-medium text-muted">Output {diff.output.same ? "unchanged" : "changed"}</p>
          {!diff.output.same ? (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2">
              <div>
                <p className="mb-1 text-[11px] text-muted">Baseline</p>
                <JsonView value={diff.output.baseline ?? null} maxLines={20} />
              </div>
              <div>
                <p className="mb-1 text-[11px] text-muted">This attempt</p>
                <JsonView value={diff.output.candidate ?? null} maxLines={20} />
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
