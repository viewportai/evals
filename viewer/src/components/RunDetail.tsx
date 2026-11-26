import type { ReactNode } from "react";
import { useHref, useViewer } from "../context.js";
import type { CaseSummary, RunFile } from "../contract/types.js";
import type { CaseFilter } from "../routing.js";
import { formatDateTime, formatDuration, shortId } from "../text/format.js";
import { CountsBar, CRUMB_LINK, GitRef, PageHeader } from "./RunList.js";
import { cn, Notice, Pill, Status, statusLabel, toneOf, Visible } from "./ui.js";

export interface RunDetailProps {
  run: RunFile;
  cases: readonly CaseSummary[];
  filter?: CaseFilter;
  tag?: string;
  className?: string;
}

const FAILING = new Set(["fail", "error", "xpass", "incomplete"]);
const PASSING = new Set(["pass", "xfail"]);
const ORDER = ["fail", "error", "xpass", "incomplete", "running", "skip", "pass", "xfail"];

/** Failing first, then live, then the rest; by id within a status. */
export function sortCases(cases: readonly CaseSummary[]): CaseSummary[] {
  const rank = (s: string): number => {
    const i = ORDER.indexOf(s);
    return i < 0 ? ORDER.length : i;
  };
  return [...cases].sort((a, b) => rank(a.status) - rank(b.status) || a.id.localeCompare(b.id));
}

export function filterCases(cases: readonly CaseSummary[], filter: CaseFilter, tag?: string): CaseSummary[] {
  return cases.filter(
    (c) =>
      (filter === "all" || (filter === "failing" ? FAILING.has(c.status) : PASSING.has(c.status))) &&
      (tag === undefined || (c.tags ?? []).includes(tag)),
  );
}

export function RunDetail({ run, cases, filter = "all", tag, className }: RunDetailProps) {
  const { link: Link } = useViewer();
  const href = useHref();
  const live = run.status === "running";
  const tags = [...new Set(cases.flatMap((c) => c.tags ?? []))].sort();
  const shown = sortCases(filterCases(cases, filter, tag));
  const failing = cases.filter((c) => FAILING.has(c.status)).length;
  const passing = cases.filter((c) => PASSING.has(c.status)).length;
  // run.json counts stay at zero while running; the cases index is fresher then.
  const counts = live || !run.counts ? countsOf(cases) : { ...run.counts, total: run.cases };

  const meta: Array<[string, ReactNode]> = [
    [
      "Started",
      <time key="s" dateTime={run.started_at}>
        {formatDateTime(run.started_at)} UTC
      </time>,
    ],
    ["Duration", live ? "running" : formatDuration(run.duration_ms)],
  ];
  if (run.mode) meta.push(["Mode", run.mode]);
  if (run.tool?.language) meta.push(["Language", LANG[run.tool.language] ?? run.tool.language]);
  if (run.git?.branch || run.git?.sha) meta.push(["Git", <GitRef key="g" git={run.git} />]);
  if (run.tenant) meta.push(["Tenant", <Visible key="t" text={run.tenant} />]);
  if (run.tool?.version) meta.push(["Version", `${run.tool.package ?? "viewport-evals"} ${run.tool.version}`]);

  const filters: Array<[CaseFilter, string, number]> = [
    ["all", "All", cases.length],
    ["failing", "Failing", failing],
    ["passing", "Passing", passing],
  ];

  return (
    <div className={cn("min-w-0", className)}>
      <PageHeader
        crumbs={[
          <Link key="runs" href={href({ name: "runs" })} className={CRUMB_LINK}>
            Eval runs
          </Link>,
          <span key="id" className="font-mono text-[12.5px]">
            {shortId(run.id, 10)}
          </span>,
        ]}
        title={<span className="break-all font-mono text-[20px] tracking-normal">{run.id}</span>}
        aside={
          <>
            {live ? (
              <span className="text-xs text-muted" aria-live="polite">
                updating every 2 s
              </span>
            ) : null}
            <Pill tone={toneOf(run.status)}>
              <span
                aria-hidden="true"
                className={cn(
                  "h-1.5 w-1.5 rounded-full bg-current",
                  live && "animate-pulse motion-reduce:animate-none",
                )}
              />
              {statusLabel(run.status)}
            </Pill>
          </>
        }
      >
        <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1.5 text-[13px]">
          {meta.map(([k, v]) => (
            <div key={k} className="flex min-w-0 items-baseline gap-1.5">
              <dt className="text-xs text-muted">{k}</dt>
              <dd className="min-w-0 text-ink">{v}</dd>
            </div>
          ))}
        </dl>
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Filter cases" className="flex items-center rounded-md border border-border bg-surface-2 p-0.5">
          {filters.map(([f, label, n]) => (
            <Link
              key={f}
              href={href({ name: "run", run: run.id, status: f, ...(tag ? { tag } : {}) })}
              aria-current={filter === f ? "page" : undefined}
              className={cn(
                "rounded-[3px] px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 motion-reduce:transition-none",
                filter === f ? "bg-surface text-ink shadow-xs" : "text-muted hover:text-ink",
              )}
            >
              {label} <span className="font-mono text-[11px] text-muted">{n}</span>
            </Link>
          ))}
        </nav>
        <CountsBar counts={counts} />
      </div>

      {tags.length ? (
        <nav aria-label="Filter by tag" className="-mt-1 mb-4 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="mr-1 text-muted">Tags</span>
          {tags.map((t) => {
            const on = t === tag;
            return (
              <Link
                key={t}
                href={href({ name: "run", run: run.id, status: filter, ...(on ? {} : { tag: t }) })}
                aria-current={on ? "page" : undefined}
                className={cn(
                  "rounded-[3px] border px-1.5 py-px font-mono text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                  on
                    ? "border-ink bg-ink text-surface"
                    : "border-border bg-surface text-muted hover:border-border-strong hover:text-ink",
                )}
              >
                <Visible text={t} />
              </Link>
            );
          })}
        </nav>
      ) : null}

      {cases.length === 0 ? (
        <Notice title={live ? "Waiting for the first case" : "No cases in this run"}>
          {live ? "Cases appear as the run writes them." : "The run index lists no cases."}
        </Notice>
      ) : shown.length === 0 ? (
        <Notice title="No cases match this filter" />
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-surface">
          <div
            aria-hidden="true"
            className="hidden grid-cols-[100px_minmax(0,1fr)_96px_80px] gap-4 border-b border-border px-4 py-2 text-[11.5px] font-medium text-muted md:grid"
          >
            <span>Verdict</span>
            <span>Case</span>
            <span className="text-right">Passes</span>
            <span className="text-right">Duration</span>
          </div>
          <ul aria-label="Cases">
            {shown.map((c) => (
              <li key={c.id} className="border-t border-border first:border-t-0">
                <Link
                  href={href({ name: "case", run: run.id, case: c.id, tab: "timeline" })}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 py-3 text-[13px] outline-none transition-colors hover:bg-bg focus-visible:bg-bg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 motion-reduce:transition-none md:grid-cols-[100px_minmax(0,1fr)_96px_80px] md:items-start"
                >
                  <Status status={c.status} className="md:pt-px" />
                  <span className="col-span-2 row-start-2 min-w-0 md:col-span-1 md:row-start-auto">
                    <Visible
                      text={c.id}
                      className="block font-mono text-[12.5px] font-medium text-ink [overflow-wrap:anywhere]"
                    />
                    {c.file ? (
                      <Visible text={c.file} className="mt-0.5 block font-mono text-[11.5px] text-muted" />
                    ) : null}
                    {c.tags?.length ? (
                      <span className="mt-1.5 flex flex-wrap gap-1">
                        {c.tags.map((t) => (
                          <span
                            key={t}
                            className="rounded-[3px] border border-border px-1.5 font-mono text-[10.5px] leading-4 text-muted"
                          >
                            <Visible text={t} />
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </span>
                  <span className="row-start-1 text-right font-mono text-[12px] tabular-nums text-muted md:row-start-auto">
                    <span className="md:hidden">
                      {c.status === "running" ? "" : `${formatDuration(c.duration_ms)} · `}
                    </span>
                    {passesText(c)}
                  </span>
                  <span className="hidden text-right font-mono text-[12px] tabular-nums text-muted md:block">
                    {c.status === "running" ? "-" : formatDuration(c.duration_ms)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const LANG: Record<string, string> = { typescript: "TypeScript", python: "Python" };

/** `2/3 of 3`: passes over required, and runs when they differ. */
function passesText(c: CaseSummary): string {
  if (c.passes === undefined || c.required === undefined) return "-";
  const base = `${c.passes}/${c.required}`;
  return c.total !== undefined && c.total !== c.required ? `${base} of ${c.total}` : base;
}

function countsOf(cases: readonly CaseSummary[]) {
  const c = { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0, total: cases.length };
  for (const x of cases) if (x.status in c && x.status !== "total") c[x.status as keyof typeof c]++;
  return c;
}
