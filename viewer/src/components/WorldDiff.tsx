/** World tab: per world, changed resources with before and after, grouped by the tool call that changed them. */
import type { ToolCallEvent, Trajectory, WorldChange, WorldFault, WorldFile } from "../contract/types.js";
import { preview } from "../text/format.js";
import { worldPath } from "../timeline/describe.js";
import { JsonView } from "./JsonView.js";
import type { EventLinkRenderer } from "./Results.js";
import { cn, Notice, Tag, Visible } from "./ui.js";

export interface WorldDiffProps {
  world: WorldFile;
  /** The attempt's trajectory, to name the tool call behind each group. */
  trajectory?: Trajectory;
  /** Renders a "Show in timeline" link for an event position. */
  renderEventLink?: EventLinkRenderer;
  className?: string;
}

interface Group {
  /** The tool_call event position, when recorded. */
  toolCall: number | undefined;
  /** The world_change event position of the first change, for links when no tool call is recorded. */
  event: number;
  changes: WorldChange[];
}

/** Changes grouped by the tool call that caused them, in trajectory order. Changes with no tool call group by event. */
export function groupByToolCall(changes: readonly WorldChange[]): Group[] {
  const groups: Group[] = [];
  const byKey = new Map<string, Group>();
  for (const c of changes) {
    const key = c.tool_call !== undefined ? `t${c.tool_call}` : `e${c.event}`;
    let g = byKey.get(key);
    if (!g) {
      g = { toolCall: c.tool_call, event: c.event, changes: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    g.changes.push(c);
  }
  return groups;
}

const OP = {
  add: { label: "added", cls: "border-success-line bg-success-soft text-success-ink" },
  remove: { label: "removed", cls: "border-danger-line bg-danger-soft text-danger-ink" },
  replace: { label: "changed", cls: "border-warning-line bg-warning-soft text-warning-ink" },
} as const;

const isScalar = (v: unknown): boolean => v === null || typeof v !== "object";

function Value({ value, tone }: { value: unknown; tone?: "before" | "after" }) {
  if (isScalar(value))
    return (
      <Visible
        text={preview(value, 200)}
        className={cn(
          "font-mono text-[12px] [overflow-wrap:anywhere]",
          tone === "before" ? "text-muted line-through decoration-danger/50" : "text-ink",
        )}
      />
    );
  return <JsonView value={value} maxLines={16} className={tone === "before" ? "opacity-80" : undefined} />;
}

function ChangeRow({ change }: { change: WorldChange }) {
  const op = OP[change.op] ?? OP.replace;
  const scalar = isScalar(change.before) && isScalar(change.after);
  return (
    <li className="grid grid-cols-1 gap-x-4 gap-y-1.5 px-3 py-2.5 sm:grid-cols-[72px_minmax(0,1fr)]">
      <span>
        <span className={cn("inline-block rounded-[3px] border px-1.5 text-[11px] leading-[18px]", op.cls)}>
          {op.label}
        </span>
      </span>
      <div className="min-w-0 space-y-1.5">
        <Visible
          text={worldPath(change.path)}
          className="block font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]"
        />
        {change.op === "replace" && scalar ? (
          <p className="flex flex-wrap items-baseline gap-x-2">
            <Value value={change.before} tone="before" />
            <span aria-hidden="true" className="text-faint">
              →
            </span>
            <span className="sr-only">changed to</span>
            <Value value={change.after} />
          </p>
        ) : change.op === "replace" ? (
          <div className="grid grid-cols-[minmax(0,1fr)] gap-2 md:grid-cols-2">
            <div>
              <p className="mb-1 text-[11px] text-muted">Before</p>
              <Value value={change.before} tone="before" />
            </div>
            <div>
              <p className="mb-1 text-[11px] text-muted">After</p>
              <Value value={change.after} />
            </div>
          </div>
        ) : change.op === "add" ? (
          <Value value={change.after} />
        ) : (
          <Value value={change.before} tone="before" />
        )}
      </div>
    </li>
  );
}

export function WorldDiff({ world, trajectory, renderEventLink, className }: WorldDiffProps) {
  const names = Object.keys(world.worlds ?? {});
  if (names.length === 0) return <Notice title="No worlds">This attempt ran without a simulated world.</Notice>;
  const toolAt = (p: number | undefined): ToolCallEvent | undefined => {
    const e = p === undefined ? undefined : trajectory?.events[p];
    return e?.type === "tool_call" ? (e as ToolCallEvent) : undefined;
  };

  return (
    <div className={cn("space-y-6", className)}>
      {names.map((name) => {
        const w = world.worlds[name];
        if (!w) return null;
        const changes = Array.isArray(w.changes) ? w.changes : [];
        const groups = groupByToolCall(changes);
        const faults: WorldFault[] = Array.isArray(w.faults) ? w.faults : [];
        return (
          <section key={name} aria-labelledby={`vpe-world-${name}`} className="min-w-0">
            <header className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <h3 id={`vpe-world-${name}`} className="flex items-baseline gap-2 text-sm font-medium text-ink">
                <span className="text-xs font-normal text-muted">world</span>
                <Visible text={name} className="font-mono" />
              </h3>
              <span className="text-xs text-muted">
                {changes.length === 0
                  ? "unchanged"
                  : `${changes.length} ${changes.length === 1 ? "change" : "changes"} by ${groups.length} ${groups.length === 1 ? "call" : "calls"}`}
              </span>
            </header>
            {faults.length ? (
              <ul className="mb-3 space-y-1.5" aria-label={`Faults in ${name}`}>
                {faults.map((f, i) => (
                  <li
                    key={`${f.event}-${i}`}
                    className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-[13px] text-danger-ink"
                  >
                    <span className="font-medium">fault</span>
                    <Visible text={f.tool_name} className="font-mono text-[12.5px]" />
                    <Visible
                      text={`${f.error.type}: ${f.error.message}`}
                      className="min-w-0 [overflow-wrap:anywhere]"
                    />
                    <span className="text-xs text-danger-ink/80">state rolled back</span>
                    {renderEventLink ? (
                      <span className="text-xs">{renderEventLink(f.event, "Show in timeline")}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {changes.length === 0 ? (
              <p className="rounded-lg border border-border bg-surface px-3 py-2.5 text-[13px] text-muted">
                No tool call changed this world.
              </p>
            ) : (
              <div className="space-y-3">
                {groups.map((g, gi) => {
                  const call = toolAt(g.toolCall);
                  return (
                    <div
                      key={`${g.toolCall ?? "e"}-${g.event}-${gi}`}
                      className="overflow-hidden rounded-lg border border-border bg-surface"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border bg-bg/60 px-3 py-2">
                        <p className="flex min-w-0 items-baseline gap-2">
                          <span className="text-xs text-muted">tool</span>
                          <Visible
                            text={call?.tool_name ?? (g.toolCall !== undefined ? "tool call" : "outside a tool call")}
                            className="font-mono text-[12.5px] font-medium text-ink"
                          />
                          {call?.args !== undefined ? (
                            <Visible
                              text={preview(call.args, 56)}
                              className="hidden min-w-0 truncate font-mono text-[11.5px] text-muted sm:inline"
                            />
                          ) : null}
                        </p>
                        <span className="flex items-center gap-2 text-xs">
                          <Tag>events[{g.toolCall ?? g.event}]</Tag>
                          {renderEventLink ? renderEventLink(g.toolCall ?? g.event, "Show in timeline") : null}
                        </span>
                      </div>
                      <ul className="divide-y divide-border">
                        {g.changes.map((c, i) => (
                          <ChangeRow key={i} change={c} />
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )}
            {w.before === undefined && w.after === undefined ? null : (
              <details className="mt-3">
                <summary className="cursor-pointer select-none text-xs text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40">
                  State before and after
                </summary>
                <div className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2">
                  <div>
                    <p className="mb-1 text-[11px] font-medium text-muted">Before</p>
                    <JsonView value={w.before} maxLines={60} label={`${name} before`} />
                  </div>
                  <div>
                    <p className="mb-1 text-[11px] font-medium text-muted">After</p>
                    <JsonView value={w.after} maxLines={60} label={`${name} after`} />
                  </div>
                </div>
              </details>
            )}
          </section>
        );
      })}
    </div>
  );
}
