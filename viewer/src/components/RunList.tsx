import { RiGitBranchLine } from "@remixicon/react";
import type { ReactNode } from "react";
import { useHref, useViewer } from "../context.js";
import type { Counts, RunSummary } from "../contract/types.js";
import { formatDateTime, formatDuration, formatRelative, shortId } from "../text/format.js";
import { cn, Notice, Status, Visible } from "./ui.js";

export interface RunListProps {
  runs: readonly RunSummary[];
  /** Older page file (`index-1.json`), when the index links one. */
  next?: string | null;
  /** Newer page, on older pages. `""` means the first page. */
  prev?: string | null;
  className?: string;
}

type PartialCounts = Partial<Counts> & { total?: number };

const LANG: Record<string, string> = { typescript: "TypeScript", python: "Python" };

/** A small stacked bar of case outcomes plus "passed of total". */
export function CountsBar({ counts, className }: { counts: PartialCounts | undefined; className?: string }) {
  const c = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0, ...(counts ?? {}) };
  const done = c.pass + c.fail + c.error + c.skip + c.xfail + c.xpass;
  const total = Math.max(c.total ?? done, done);
  const ok = c.pass + c.xfail;
  const bad = c.fail + c.error + c.xpass;
  const pct = (n: number): string => `${total ? (n / total) * 100 : 0}%`;
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <span
        aria-hidden="true"
        className="flex h-1.5 w-[72px] shrink-0 overflow-hidden rounded-full bg-surface-2 ring-1 ring-inset ring-border"
      >
        <span className="h-full bg-success" style={{ width: pct(ok) }} />
        <span className="h-full bg-danger" style={{ width: pct(bad) }} />
        <span className="h-full bg-border-strong" style={{ width: pct(c.skip) }} />
      </span>
      <span className="whitespace-nowrap font-mono text-[12px] tabular-nums text-ink">
        {ok}/{total}
        {bad ? <span className="text-danger-ink"> · {bad} failed</span> : null}
      </span>
    </span>
  );
}

export function GitRef({ git }: { git: RunSummary["git"] }) {
  if (!git?.branch && !git?.sha) return <span className="text-faint">-</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-muted">
      <RiGitBranchLine aria-hidden="true" size={13} className="shrink-0" />
      {git.branch ? <Visible text={git.branch} className="min-w-0 truncate text-ink" /> : null}
      {git.sha ? <span className="shrink-0 font-mono text-[11.5px]">{git.sha.slice(0, 7)}</span> : null}
      {git.dirty ? <span className="shrink-0 text-[11px] text-warning-ink">dirty</span> : null}
    </span>
  );
}

export function PageHeader({
  crumbs,
  title,
  aside,
  children,
}: {
  crumbs: ReactNode[];
  title: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  const { chrome } = useViewer();
  // Embedded: the host's header names the page, so drop the breadcrumb and the h1; status (`aside`) and the content
  // under the title stay.
  if (chrome === "embedded")
    return aside || children ? (
      <div className="mb-5 [&>:first-child]:mt-0">
        {aside ? <div className="mb-2 flex flex-wrap items-center justify-end gap-2">{aside}</div> : null}
        {children}
      </div>
    ) : null;
  return (
    <header className="mb-5">
      {crumbs.length ? (
        <nav aria-label="Breadcrumb" className="mb-2 text-[13px] text-muted">
          <ol className="flex min-w-0 flex-wrap items-center gap-x-1.5">
            {crumbs.map((c, i) => (
              <li key={i} className="flex min-w-0 items-center gap-x-1.5">
                {i > 0 ? (
                  <span aria-hidden="true" className="text-faint">
                    /
                  </span>
                ) : null}
                {c}
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <h1 className="min-w-0 text-[22px] font-medium leading-tight tracking-[-0.01em] text-ink [overflow-wrap:anywhere]">
          {title}
        </h1>
        {aside ? <div className="flex shrink-0 flex-wrap items-center gap-2">{aside}</div> : null}
      </div>
      {children}
    </header>
  );
}

const crumbLink = "rounded-sm outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40";
export const CRUMB_LINK = crumbLink;

export function RunList({ runs, next, prev, className }: RunListProps) {
  const { link: Link, now } = useViewer();
  const href = useHref();
  const live = runs.filter((r) => r.status === "running").length;
  return (
    <div className={cn("min-w-0", className)}>
      <PageHeader
        crumbs={[]}
        title="Eval runs"
        aside={live ? <Status status="running" label={`${live} running`} className="text-[13px]" /> : null}
      >
        <p className="mt-1 text-[13px] text-muted">
          {runs.length === 0
            ? "No runs yet."
            : `${runs.length} ${runs.length === 1 ? "run" : "runs"}${prev !== undefined && prev !== null ? " on this page" : ""}, newest first.`}
        </p>
      </PageHeader>
      {runs.length === 0 ? (
        <Notice title="No runs in this results directory">
          Run <code className="font-mono text-[12px] text-ink">viewport-evals run</code> and refresh. Runs missing from
          the index are not shown;{" "}
          <code className="font-mono text-[12px] text-ink">viewport-evals results reindex</code> rebuilds it.
        </Notice>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-surface">
          <div
            aria-hidden="true"
            className="hidden grid-cols-[104px_minmax(0,1.3fr)_minmax(0,1fr)_170px_76px_104px] gap-4 border-b border-border px-4 py-2 text-[11.5px] font-medium text-muted md:grid"
          >
            <span>Status</span>
            <span>Run</span>
            <span>Git</span>
            <span>Cases</span>
            <span className="text-right">Duration</span>
            <span className="text-right">Started</span>
          </div>
          <ul aria-label="Runs">
            {runs.map((r) => (
              <li key={r.id} className="border-t border-border first:border-t-0">
                <Link
                  href={href({ name: "run", run: r.id, status: "all" })}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 px-4 py-3 text-[13px] outline-none transition-colors hover:bg-bg focus-visible:bg-bg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 motion-reduce:transition-none md:grid-cols-[104px_minmax(0,1.3fr)_minmax(0,1fr)_170px_76px_104px] md:items-center"
                >
                  <Status status={r.status} className="order-1 md:order-none" />
                  <span className="order-3 col-span-2 flex min-w-0 items-baseline gap-2 md:order-none md:col-span-1">
                    <span className="min-w-0 truncate font-mono text-[12.5px] font-medium text-ink" title={r.id}>
                      {shortId(r.id, 10)}
                    </span>
                    <span className="shrink-0 text-[12px] text-muted">
                      {LANG[r.language] ?? r.language} · {r.mode}
                    </span>
                    {r.tenant ? (
                      <span className="shrink-0 text-[11.5px] text-muted">
                        tenant <Visible text={r.tenant} className="text-ink" />
                      </span>
                    ) : null}
                  </span>
                  <span className="order-4 col-span-2 min-w-0 text-[12.5px] md:order-none md:col-span-1">
                    <GitRef git={r.git} />
                  </span>
                  {r.status === "running" ? (
                    <span className="order-5 font-mono text-[12px] text-muted md:order-none">
                      {r.cases ?? "-"} {r.cases === 1 ? "case" : "cases"}, running
                    </span>
                  ) : (
                    <CountsBar
                      counts={{ ...r.counts, ...(r.cases !== undefined ? { total: r.cases } : {}) }}
                      className="order-5 md:order-none"
                    />
                  )}
                  <span className="order-6 text-right font-mono text-[12px] tabular-nums text-muted md:order-none">
                    {r.status === "running" ? "-" : formatDuration(r.duration_ms)}
                  </span>
                  <time
                    dateTime={r.started_at}
                    title={`${formatDateTime(r.started_at)} UTC`}
                    className="order-2 text-right text-[12.5px] text-muted md:order-none"
                  >
                    {formatRelative(r.started_at, now())}
                  </time>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(next || (prev !== undefined && prev !== null)) && (
        <nav aria-label="Pages" className="mt-4 flex justify-between text-[13px]">
          {prev !== undefined && prev !== null ? (
            <Link
              href={href(prev ? { name: "runs", page: prev } : { name: "runs" })}
              className={cn(crumbLink, "text-muted")}
            >
              Newer runs
            </Link>
          ) : (
            <span />
          )}
          {next ? (
            <Link href={href({ name: "runs", page: next })} className={cn(crumbLink, "text-muted")}>
              Older runs
            </Link>
          ) : null}
        </nav>
      )}
    </div>
  );
}
