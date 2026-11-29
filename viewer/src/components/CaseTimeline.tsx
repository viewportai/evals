/**
 * The shared timeline, used by `viewport-evals ui` and Console. Takes a `Trajectory` value, not a URL, so Console renders
 * daemon sessions, stored runs and eval attempts with the same component.
 */
import {
  RiArrowDownSLine,
  RiArrowLeftRightLine,
  RiArrowRightSLine,
  RiChat3Line,
  RiCloseCircleFill,
  RiCodeSSlashLine,
  RiCpuLine,
  RiDatabase2Line,
  RiFileTextLine,
  RiPauseCircleLine,
  RiPlayCircleLine,
  RiRobot2Line,
  RiShieldCheckLine,
  RiStackLine,
  RiToolsLine,
} from "@remixicon/react";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalEvent,
  InvariantResult,
  MessageEvent,
  ModelCallEvent,
  ToolCallEvent,
  Trajectory,
  TrajectoryEvent,
  WorldChangeEvent,
} from "../contract/types.js";
import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatInt,
  formatOffset,
  formatTokens,
  formatUsd,
  shortId,
} from "../text/format.js";
import {
  ancestorsOf,
  buildTimeline,
  type Category,
  type EpisodeRow,
  type EventRow,
  type GapRow,
  type TimelineRow,
  type TimeMode,
  type ViolationRow,
} from "../timeline/build.js";
import {
  approvalLetThrough,
  approvalStatus,
  describeChange,
  describeEvent,
  policyLabel,
  violationMessage,
} from "../timeline/describe.js";
import { isTruncated, type Truncation, truncationsOf } from "../timeline/truncation.js";
import { JsonView } from "./JsonView.js";
import { TruncatedNote, TruncatedValue } from "./Truncated.js";
import { cn, KeyValues, Notice, Tag, Visible } from "./ui.js";

export interface CaseTimelineProps {
  trajectory: Trajectory;
  /** Invariant results for this attempt; failures are pinned under the events they name. */
  invariants?: readonly InvariantResult[];
  /** Event to scroll to, expand and highlight, by file position (0-based index in `trajectory.events`), the way
   *  result files reference events. */
  focusEvent?: number;
  /** Shows the live marker; the host keeps passing a growing trajectory. */
  live?: boolean;
  /** Initial time mode for simulated runs. Virtual by default. */
  defaultTimeMode?: TimeMode;
  /** Builds a link for an invariant failure (to the Invariants tab). Plain text when absent. */
  renderInvariantLink?: (name: string, children: ReactNode) => ReactNode;
  /** Rows rendered before "Show all". */
  rowLimit?: number;
  /** The attempt's cost as the CLI reports it (the verdict's `runs[n].stats.cost_usd`, priced from the config's
   *  table). Shown instead of the sum of event `usage.cost_usd` when it is a number. */
  costUsd?: number | null;
  className?: string;
}

const ICONS: Record<Category, typeof RiCpuLine> = {
  agent: RiRobot2Line,
  model: RiCpuLine,
  tool: RiToolsLine,
  approval: RiShieldCheckLine,
  skill: RiStackLine,
  context: RiFileTextLine,
  world: RiDatabase2Line,
  message: RiChat3Line,
  handoff: RiArrowLeftRightLine,
  suspend: RiPauseCircleLine,
  resume: RiPlayCircleLine,
  generic: RiCodeSSlashLine,
};

const TONE_TEXT = {
  default: "text-ink",
  danger: "text-danger-ink",
  warning: "text-warning-ink",
  success: "text-success-ink",
} as const;

const BADGE = {
  default: "border-border text-muted",
  danger: "border-danger-line bg-danger-soft text-danger-ink",
  warning: "border-warning-line bg-warning-soft text-warning-ink",
  success: "border-success-line bg-success-soft text-success-ink",
} as const;

export function CaseTimeline({
  trajectory,
  invariants,
  focusEvent,
  live = false,
  defaultTimeMode = "virtual",
  renderInvariantLink,
  rowLimit = 600,
  costUsd,
  className,
}: CaseTimelineProps) {
  const [mode, setMode] = useState<TimeMode>(defaultTimeMode);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);

  const timeline = useMemo(
    () => buildTimeline(trajectory, { invariants: invariants ?? [], mode }),
    [trajectory, invariants, mode],
  );

  const focusEventId = focusEvent === undefined ? undefined : timeline.keyAt(focusEvent);

  // Focus: expand the event, open its ancestors, scroll it into view.
  useEffect(() => {
    if (!focusEventId) return;
    const ancestors = ancestorsOf(trajectory, focusEventId);
    setCollapsed((c) => {
      if (!ancestors.some((a) => c.has(a))) return c;
      const n = new Set(c);
      for (const a of ancestors) n.delete(a);
      return n;
    });
    setExpanded((e) => (e.has(focusEventId) ? e : new Set(e).add(focusEventId)));
    const el = listRef.current?.querySelector(`[data-key="${cssEscape(focusEventId)}"]`);
    if (el && "scrollIntoView" in el) (el as HTMLElement).scrollIntoView({ block: "center" });
  }, [focusEventId, trajectory]);

  const visible = useMemo(() => hideCollapsed(timeline.rows, collapsed), [timeline.rows, collapsed]);
  const rows = showAll ? visible : visible.slice(0, rowLimit);
  const maxWall = useMemo(
    () => Math.max(1, ...timeline.rows.map((r) => (r.kind === "event" && r.at !== undefined ? r.at : 0))),
    [timeline.rows],
  );

  const toggle = (set: typeof setExpanded, key: string): void =>
    set((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const onListKey = (e: KeyboardEvent<HTMLOListElement>): void => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-row-button]") ?? []);
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const j = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : i + (e.key === "ArrowDown" ? 1 : -1);
    buttons[Math.max(0, Math.min(buttons.length - 1, j))]?.focus();
  };

  const s = timeline.summary;
  const stats: Array<[string, string]> = [
    [timeline.gaps.length ? "Active" : "Duration", formatDuration(s.activeMs)],
    ...(timeline.gaps.length ? ([["Elapsed", formatDuration(s.elapsedMs)]] as Array<[string, string]>) : []),
    ["Model calls", formatInt(s.modelCalls)],
    ["Tokens", `${formatTokens(s.inputTokens)} in / ${formatTokens(s.outputTokens)} out`],
    ["Cost", formatUsd(typeof costUsd === "number" ? costUsd : s.costUsd)],
    ["Tool calls", formatInt(s.toolCalls)],
  ];
  if (s.errors) stats.push(["Errors", formatInt(s.errors)]);

  return (
    <section aria-label="Timeline" className={cn("min-w-0 text-[13px]", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 pb-3">
        <dl className="flex flex-wrap gap-x-5 gap-y-1.5">
          {stats.map(([k, v]) => (
            <div key={k} className="flex items-baseline gap-1.5">
              <dt className="text-xs text-muted">{k}</dt>
              <dd className={cn("font-mono text-[12.5px] text-ink", k === "Errors" && "text-danger-ink")}>{v}</dd>
            </div>
          ))}
        </dl>
        <div className="flex items-center gap-3">
          {live ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-ink">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink motion-reduce:animate-none"
              />
              live
            </span>
          ) : null}
          {timeline.simulated ? (
            <TimeToggle mode={timeline.mode} hasWall={timeline.hasWall} onChange={setMode} />
          ) : null}
        </div>
      </div>

      {timeline.unpinned.length > 0 ? (
        <ul className="mb-3 space-y-1.5" aria-label="Invariant failures without an event">
          {timeline.unpinned.map((r) => (
            <li
              key={r.name}
              className="flex gap-2 rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-danger-ink"
            >
              <RiCloseCircleFill aria-hidden="true" size={15} className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                <span className="font-medium">invariant {r.name}</span>
                {": "}
                <Visible text={violationMessage(r.name, r.message)} multiline className="whitespace-pre-wrap" />
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {timeline.rows.length === 0 ? (
        <Notice title={live ? "Waiting for the first event" : "No events"}>
          {live
            ? "The attempt has started; events appear here as the writer appends them."
            : "This trajectory recorded no events."}
        </Notice>
      ) : (
        <div className="rounded-lg border border-border bg-surface">
          <div
            aria-hidden="true"
            className="hidden grid-cols-[64px_minmax(0,1fr)_150px] items-center gap-3 border-b border-border px-3 py-1.5 text-[11px] font-medium text-muted lg:grid"
          >
            <span className="text-right">
              {timeline.mode === "wall" ? "Wall" : timeline.simulated ? "Virtual" : "Time"}
            </span>
            <span>Event</span>
            <span>{timeline.gaps.length ? "Active time" : "Span"}</span>
          </div>
          <ol aria-label="Events" ref={listRef} onKeyDown={onListKey} className="py-1">
            {rows.map((row) => {
              switch (row.kind) {
                case "episode":
                  return <EpisodeBand key={row.key} row={row} first={row === rows[0]} />;
                case "gap":
                  return <GapBand key={row.key} row={row} />;
                case "violation":
                  return <ViolationLine key={row.key} row={row} renderLink={renderInvariantLink} />;
                case "event":
                  return (
                    <EventLine
                      key={row.key}
                      row={row}
                      open={expanded.has(row.key)}
                      focused={row.key === focusEventId}
                      collapsed={collapsed.has(row.key)}
                      onToggle={() => toggle(setExpanded, row.key)}
                      onCollapse={() => toggle(setCollapsed, row.key)}
                      axis={timeline.mode === "wall" ? maxWall : timeline.axisMs}
                      mode={timeline.mode}
                    />
                  );
              }
            })}
          </ol>
          {visible.length > rows.length ? (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="w-full border-t border-border px-3 py-2 text-left text-xs text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
            >
              Show all {formatInt(visible.length)} rows
            </button>
          ) : null}
        </div>
      )}
      {timeline.duplicates > 0 ? (
        <p className="mt-2 text-xs text-muted">
          {timeline.duplicates} repeated {timeline.duplicates === 1 ? "event" : "events"} dropped by id (at-least-once
          writes).
        </p>
      ) : null}
    </section>
  );
}

function cssEscape(s: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

/** Drops rows under a collapsed event row (deeper rows until the depth returns). */
export function hideCollapsed(rows: readonly TimelineRow[], collapsed: ReadonlySet<string>): TimelineRow[] {
  const out: TimelineRow[] = [];
  let hideBelow: number | undefined;
  for (const r of rows) {
    if (hideBelow !== undefined) {
      if (r.kind !== "episode" && r.depth > hideBelow) continue;
      hideBelow = undefined;
    }
    out.push(r);
    if (r.kind === "event" && collapsed.has(r.key)) hideBelow = r.depth;
  }
  return out;
}

function TimeToggle({
  mode,
  hasWall,
  onChange,
}: {
  mode: TimeMode;
  hasWall: boolean;
  onChange: (m: TimeMode) => void;
}) {
  const opts: Array<[TimeMode, string]> = [
    ["virtual", "Virtual time"],
    ["wall", "Wall time"],
  ];
  return (
    <fieldset className="flex items-center rounded-md border border-border bg-surface-2 p-0.5">
      <legend className="sr-only">Time axis</legend>
      {opts.map(([m, label]) => {
        const disabled = m === "wall" && !hasWall;
        return (
          <label
            key={m}
            title={disabled ? "This trajectory recorded no wall times" : undefined}
            className={cn(
              "relative cursor-pointer select-none rounded-[3px] px-2.5 py-1 text-xs font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/40 motion-reduce:transition-none",
              mode === m ? "bg-surface text-ink shadow-xs" : "text-muted hover:text-ink",
              disabled && "cursor-not-allowed opacity-50 hover:text-muted",
            )}
          >
            <input
              type="radio"
              name="viewport-evals-time"
              className="sr-only"
              checked={mode === m}
              disabled={disabled}
              onChange={() => onChange(m)}
            />
            {label}
          </label>
        );
      })}
    </fieldset>
  );
}

/** Tree guides and the ├ / └ connector, drawn with borders so they stay continuous when rows wrap. */
function TreeGuides({ depth, guides, last }: { depth: number; guides: boolean[]; last: boolean }) {
  if (depth === 0) return null;
  return (
    <>
      {guides.map((on, i) => (
        <span key={i} aria-hidden="true" className="relative w-4 shrink-0 self-stretch">
          {on ? <span className="absolute bottom-0 left-[7px] top-0 border-l border-border-strong" /> : null}
        </span>
      ))}
      <span aria-hidden="true" className="relative w-4 shrink-0 self-stretch">
        <span
          className={cn("absolute left-[7px] top-0 border-l border-border-strong", last ? "h-[15px]" : "bottom-0")}
        />
        <span className="absolute left-[7px] top-[15px] w-[7px] border-t border-border-strong" />
      </span>
    </>
  );
}

function Bar({ row, axis, mode }: { row: EventRow; axis: number; mode: TimeMode }) {
  const at = mode === "wall" ? (row.at ?? 0) : row.activeAt;
  const left = Math.min(100, Math.max(0, (at / axis) * 100));
  const width = mode === "wall" || row.duration === undefined ? 0 : (row.duration / axis) * 100;
  const color =
    row.event.error !== undefined && row.event.error !== null
      ? "bg-danger"
      : row.category === "agent"
        ? "bg-border-strong"
        : row.category === "model"
          ? "bg-ink/70"
          : row.category === "tool"
            ? "bg-ink/40"
            : "bg-muted/50";
  return (
    <span aria-hidden="true" className="relative hidden h-[18px] w-[150px] shrink-0 lg:block">
      <span className="absolute inset-x-0 top-1/2 border-t border-dashed border-border" />
      <span
        className={cn("absolute top-[5px] h-2 rounded-[2px]", color)}
        style={{ left: `${Math.min(left, 99)}%`, width: `max(3px, ${Math.min(width, 100 - left)}%)` }}
      />
    </span>
  );
}

function EventLine({
  row,
  open,
  focused,
  collapsed,
  onToggle,
  onCollapse,
  axis,
  mode,
}: {
  row: EventRow;
  open: boolean;
  focused: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onCollapse: () => void;
  axis: number;
  mode: TimeMode;
}) {
  const text = describeEvent(row.event, row.category);
  const Icon = ICONS[row.category];
  const detailId = `vpe-detail-${row.position}`;
  const failed = row.pins.length > 0;
  const metrics = [...text.metrics];
  if (row.duration !== undefined) metrics.push(formatDuration(row.duration));
  return (
    <li
      data-key={row.key}
      className={cn(
        "relative",
        failed && "before:absolute before:inset-y-0 before:left-0 before:w-[2px] before:bg-danger",
        focused && "bg-primary-soft",
      )}
    >
      <div className="grid grid-cols-[44px_minmax(0,1fr)] gap-x-2 px-2 sm:grid-cols-[64px_minmax(0,1fr)] sm:gap-x-3 sm:px-3">
        <span className="pt-[7px] text-right font-mono text-[11.5px] tabular-nums text-muted">
          {row.estimated && mode === "virtual" ? (
            // No recorded time: show the position result files use (`events[3]`).
            <span title={`events[${row.position}], no recorded time`} className="text-faint">
              #{row.position}
            </span>
          ) : row.at === undefined ? (
            ""
          ) : (
            formatOffset(row.at)
          )}
        </span>
        <div className="flex min-w-0 items-stretch">
          <TreeGuides depth={row.depth} guides={row.guides} last={row.last} />
          {row.hasChildren ? (
            <button
              type="button"
              onClick={onCollapse}
              aria-expanded={!collapsed}
              aria-label={`${collapsed ? "Expand" : "Collapse"} ${text.kind} ${text.name}`}
              className="mt-[5px] grid h-[20px] w-4 shrink-0 place-items-center self-start rounded-sm text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {collapsed ? <RiArrowRightSLine size={14} /> : <RiArrowDownSLine size={14} />}
            </button>
          ) : (
            <span className="w-4 shrink-0" />
          )}
          <button
            type="button"
            data-row-button=""
            aria-expanded={open}
            aria-controls={detailId}
            onClick={onToggle}
            className="group flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-0.5 rounded-md py-1 pl-1 pr-1 text-left outline-none hover:bg-bg focus-visible:ring-2 focus-visible:ring-primary/40 lg:flex-nowrap lg:items-center"
          >
            <span className="flex min-w-0 max-w-full items-center gap-2">
              <span
                className={cn(
                  "grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[4px] border border-border bg-bg text-muted",
                  text.tone === "danger" && "border-danger-line bg-danger-soft text-danger-ink",
                )}
              >
                <Icon aria-hidden="true" size={13} />
              </span>
              <span className="shrink-0 text-xs text-muted">{text.kind}</span>
              <Visible
                text={text.name}
                className={cn(
                  "min-w-0 truncate font-medium",
                  row.category === "tool" || row.category === "world" || row.category === "skill"
                    ? "font-mono text-[12.5px]"
                    : "",
                  TONE_TEXT[text.tone === "danger" ? "danger" : "default"],
                )}
              />
              {text.badge ? (
                <span className={cn("shrink-0 rounded-[3px] border px-1.5 text-[10.5px] leading-4", BADGE[text.tone])}>
                  {text.badge}
                </span>
              ) : null}
              {failed ? (
                <span className="shrink-0 rounded-[3px] border border-danger-line bg-danger-soft px-1.5 text-[10.5px] leading-4 text-danger-ink">
                  {row.pins.length === 1 ? "invariant" : `${row.pins.length} invariants`}
                </span>
              ) : null}
            </span>
            {text.detail ? (
              <Visible
                text={text.detail}
                className={cn(
                  "w-full min-w-0 pl-[30px] font-mono text-[11.5px] text-muted [overflow-wrap:anywhere] lg:w-auto lg:flex-1 lg:truncate lg:pl-0",
                  text.tone === "danger" && row.category !== "approval" && "text-danger-ink",
                )}
              />
            ) : (
              <span className="hidden flex-1 lg:block" />
            )}
            {metrics.length ? (
              <span className="flex shrink-0 gap-3 pl-[30px] font-mono text-[11.5px] tabular-nums text-muted lg:pl-0">
                {metrics.map((m) => (
                  <span key={m}>{m}</span>
                ))}
              </span>
            ) : null}
            <Bar row={row} axis={axis} mode={mode} />
          </button>
        </div>
      </div>
      {open ? (
        <div id={detailId} className="pb-3 pl-[56px] pr-3 sm:pl-[100px]">
          <EventDetail event={row.event} category={row.category} position={row.position} />
        </div>
      ) : (
        <div id={detailId} hidden />
      )}
    </li>
  );
}

function ViolationLine({
  row,
  renderLink,
}: {
  row: ViolationRow;
  renderLink: CaseTimelineProps["renderInvariantLink"];
}) {
  const r = row.pin.result;
  const v = row.pin.violation;
  const where = [v.step !== undefined ? `step ${v.step}` : "", v.turn !== undefined ? `turn ${v.turn}` : ""]
    .filter(Boolean)
    .join(", ");
  const name = <span className="font-medium">invariant {r.name}</span>;
  return (
    <li className="relative before:absolute before:inset-y-0 before:left-0 before:w-[2px] before:bg-danger">
      <div className="grid grid-cols-[44px_minmax(0,1fr)] gap-x-2 px-2 sm:grid-cols-[64px_minmax(0,1fr)] sm:gap-x-3 sm:px-3">
        <span />
        <div className="flex min-w-0 items-stretch">
          <TreeGuides depth={row.depth} guides={row.guides} last={row.last} />
          <span className="w-4 shrink-0" />
          <p className="flex min-w-0 flex-1 items-start gap-2 py-1 pl-1 text-danger-ink">
            <RiCloseCircleFill aria-hidden="true" size={15} className="mt-[3px] shrink-0" />
            <span className="min-w-0 py-px [overflow-wrap:anywhere]">
              {renderLink ? renderLink(r.name, name) : name}
              {": "}
              <Visible text={violationMessage(r.name, v.message)} multiline className="whitespace-pre-wrap" />
              {where ? <span className="text-danger-ink/80"> ({where})</span> : null}
            </span>
          </p>
        </div>
      </div>
    </li>
  );
}

function GapBand({ row }: { row: GapRow }) {
  const g = row.gap;
  const waitFor = g.suspend.wait_for;
  const reason = g.suspend.reason;
  const resumeReason = g.resume?.reason;
  // Human decisions live on the approval event that ended the wait, not on the resume.
  const decision = g.approval;
  const outcome = approvalStatus(decision?.status);
  // Approved by a human or allowed by policy both let the action run; only denied and expired read as failures.
  const decisionTone = approvalLetThrough(decision?.status)
    ? "text-success-ink"
    : outcome === "denied" || outcome === "expired"
      ? "text-danger-ink"
      : "text-muted";
  return (
    <li className="px-2 py-1.5 sm:px-3">
      <div className="grid grid-cols-[44px_minmax(0,1fr)] gap-x-2 sm:grid-cols-[64px_minmax(0,1fr)] sm:gap-x-3">
        <span className="pt-2 text-right font-mono text-[11.5px] tabular-nums text-muted">
          {row.at === undefined ? "" : formatOffset(row.at)}
        </span>
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-dashed border-border-strong bg-bg px-3 py-2"
          style={{ marginLeft: `${row.depth * 16}px` }}
        >
          <RiPauseCircleLine aria-hidden="true" size={15} className="shrink-0 text-warning-ink" />
          <span className="font-medium text-ink">
            Suspended {formatDuration(g.duration)}
            {g.open ? <span className="font-normal text-muted"> so far</span> : null}
          </span>
          <span className="min-w-0 text-muted [overflow-wrap:anywhere]">
            {waitFor ? (
              <>
                waiting for <Visible text={waitFor} />{" "}
              </>
            ) : null}
            <span className="font-mono text-[12px]" title={g.suspend.wait_id}>
              <Visible text={shortId(String(g.suspend.wait_id ?? ""), 10)} />
            </span>
            {reason ? (
              <>
                {" · "}
                <Visible text={reason} />
              </>
            ) : null}
          </span>
          {g.resume ? (
            <span className="inline-flex items-center gap-1.5 text-muted sm:ml-auto">
              <RiPlayCircleLine aria-hidden="true" size={14} className="text-success-ink" />
              resumed
              {resumeReason ? (
                <>
                  {": "}
                  <Visible text={resumeReason} className="text-ink" />
                </>
              ) : null}
            </span>
          ) : (
            <span className="text-warning-ink sm:ml-auto">not resumed</span>
          )}
          {decision ? (
            <span className={cn("basis-full text-xs sm:basis-auto", decisionTone)}>
              {outcome}
              {decision.decided_by ? (
                <>
                  {" by "}
                  <Visible text={decision.decided_by} className="font-mono text-[11.5px]" />
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function EpisodeBand({ row, first }: { row: EpisodeRow; first: boolean }) {
  const ep = row.episode;
  return (
    <li className={cn("border-b border-border bg-surface-2/70 px-2 py-1.5 sm:px-3", !first && "mt-1 border-t")}>
      <div className="grid grid-cols-[44px_minmax(0,1fr)] gap-x-2 sm:grid-cols-[64px_minmax(0,1fr)] sm:gap-x-3">
        <span className="text-right font-mono text-[11.5px] tabular-nums text-muted">{formatOffset(ep.start)}</span>
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs">
          <span className="font-medium text-ink">Episode {ep.n}</span>
          <Visible text={ep.id} className="font-mono text-[11.5px] text-muted" />
          {ep.where.map(([k, v]) => (
            <span key={k} className="text-muted">
              {k} <Visible text={v} className="font-mono text-[11.5px] text-ink" />
            </span>
          ))}
          <span className="text-muted">
            {ep.events} {ep.events === 1 ? "event" : "events"} · active {formatDuration(ep.end - ep.start)}
          </span>
        </p>
      </div>
    </li>
  );
}

const usageRows = (u: NonNullable<ModelCallEvent["usage"]>): Array<[string, string]> =>
  (
    [
      ["Input tokens", u.input_tokens],
      ["Output tokens", u.output_tokens],
      ["Cache read", u.cache_read_tokens],
      ["Cache write", u.cache_write_tokens],
      ["Reasoning", u.reasoning_tokens],
    ] as Array<[string, number | undefined]>
  )
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k, formatTokens(v)] as [string, string])
    .concat(u.cost_usd !== undefined && u.cost_usd !== null ? [["Cost", formatCost(u.cost_usd)]] : []);

function Block({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-[11px] font-medium text-muted">{label}</p>
      {children}
    </div>
  );
}

export function EventDetail({
  event,
  category,
  position,
}: {
  event: TrajectoryEvent;
  category: Category;
  /** File position, shown as `events[<n>]` to match result files and messages. */
  position?: number;
}) {
  const meta: Array<[ReactNode, ReactNode]> = [];
  const mono = (v: string): ReactNode => <Visible text={v} className="font-mono text-[12px]" />;
  if (position !== undefined) meta.push(["Position", mono(`events[${position}]`)]);
  if (event.id) meta.push(["Event", mono(event.id)]);
  if (event.parent_id) meta.push(["Parent", mono(event.parent_id)]);
  if (event.turn !== undefined || event.step !== undefined)
    meta.push(["Turn, step", `${event.turn ?? "-"}, ${event.step ?? "-"}`]);
  if (event.started_at) meta.push(["Started", `${formatDateTime(event.started_at)} UTC`]);
  if (event.latency_ms !== undefined) meta.push(["Latency", formatDuration(event.latency_ms)]);
  const blocks: ReactNode[] = [];
  const truncations = truncationsOf(event);
  const cut = new Map<string, Truncation>(truncations.map((t) => [t.path, t]));
  const placed = new Set<string>();
  /** A field's block: the truncated treatment when it was cut, else `whole`. */
  const field = (name: string, label: string, whole: ReactNode): ReactNode => {
    const t = cut.get(name);
    if (t) placed.add(name);
    return (
      <Block key={name} label={label}>
        {t ? <TruncatedValue t={t} /> : whole}
      </Block>
    );
  };

  if (category === "model") {
    const m = event as ModelCallEvent;
    if (m.provider) meta.push(["Provider", m.provider]);
    if (m.finish_reason) meta.push(["Finish", m.finish_reason]);
    if (m.usage)
      for (const [k, v] of usageRows(m.usage))
        meta.push([
          k,
          <span key={k} className="font-mono text-[12px]">
            {v}
          </span>,
        ]);
    if (m.input_messages !== undefined)
      blocks.push(
        <Block key="in" label="Input messages">
          <JsonView value={m.input_messages} maxLines={24} />
        </Block>,
      );
    if (m.output_messages !== undefined)
      blocks.push(
        <Block key="out" label="Output messages">
          <JsonView value={m.output_messages} maxLines={24} />
        </Block>,
      );
  } else if (category === "tool") {
    const t = event as ToolCallEvent;
    if (t.call_id) meta.push(["Call id", mono(t.call_id)]);
    blocks.push(field("args", "Args", <JsonView value={t.args ?? null} label="Args" />));
    if (t.result !== undefined || cut.has("result"))
      blocks.push(field("result", "Result", <JsonView value={t.result ?? null} label="Result" />));
  } else if (category === "approval") {
    const a = event as ApprovalEvent;
    for (const [k, v] of [
      ["Approval", a.approval_id],
      ["Tool call", a.tool_call_id],
    ] as Array<[string, string | undefined]>)
      if (v) meta.push([k, mono(v)]);
    if (a.decision) meta.push(["Policy", <Visible key="p" text={policyLabel(a.decision).replace(/^Policy: /, "")} />]);
    if (a.status) meta.push(["Status", <Visible key="s" text={approvalStatus(a.status)} />]);
    if (a.decided_by) meta.push(["Decided by", mono(a.decided_by)]);
    if (a.reason) meta.push(["Reason", <Visible key="r" text={a.reason} multiline />]);
  } else if (category === "world" && event.type === "world_change") {
    const w = event as WorldChangeEvent;
    blocks.push(
      <Block key="changes" label={`Changes to ${w.world}`}>
        <ul className="divide-y divide-border rounded-md border border-border bg-surface font-mono text-[12px]">
          {(w.changes ?? []).map((c, i) => (
            <li key={i} className="px-3 py-1.5 [overflow-wrap:anywhere]">
              <span className="mr-2 text-muted">{c.op}</span>
              <Visible text={describeChange(c, 60)} />
            </li>
          ))}
        </ul>
      </Block>,
    );
  } else if (category === "message") {
    const m = event as MessageEvent;
    blocks.push(
      field(
        "content",
        "Content",
        typeof m.content === "string" ? (
          <p className="whitespace-pre-wrap rounded-md border-l-2 border-border-strong bg-surface px-3 py-2 text-[13px] leading-relaxed [overflow-wrap:anywhere]">
            <Visible text={m.content} multiline />
          </p>
        ) : (
          <JsonView value={m.content} />
        ),
      ),
    );
  }
  if (event.error)
    blocks.push(
      <Block key="error" label="Error">
        <JsonView value={event.error} />
      </Block>,
    );
  if (event.attributes && Object.keys(event.attributes).length)
    blocks.push(
      <Block key="attrs" label="Attributes">
        <JsonView value={event.attributes} maxLines={16} />
      </Block>,
    );

  const unplaced = truncations.filter((t) => !placed.has(t.path));
  return (
    <div className="space-y-3 rounded-md border border-border bg-bg/60 p-3">
      {unplaced.length || (isTruncated(event) && truncations.length === 0) ? (
        <TruncatedNote items={unplaced} bare={truncations.length === 0} />
      ) : null}
      {meta.length ? <KeyValues items={meta} /> : null}
      {blocks.length ? <div className="grid grid-cols-[minmax(0,1fr)] gap-3 xl:grid-cols-2">{blocks}</div> : null}
      <details className="group">
        <summary className="cursor-pointer select-none text-xs text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40">
          Raw event
        </summary>
        <JsonView value={event} className="mt-2" maxLines={60} />
      </details>
    </div>
  );
}
