/**
 * `<EvalsViewer baseUrl basePath link navigate />`: the whole viewer, routed by the host's location relative to
 * `basePath`. It reads static files relative to `baseUrl` (the directory is the API) and polls while a run is live.
 */
import { type ReactNode, useMemo } from "react";
import { type LinkComponent, useHref, useViewer, type ViewerChrome, ViewerProvider } from "../context.js";
import type {
  AttemptSummary,
  AttemptsIndex,
  CasesIndex,
  InvariantResult,
  InvariantsFile,
  RunFile,
  RunsIndex,
  TrajectoryDiffFile,
  Verdict,
  WorldFile,
} from "../contract/types.js";
import { type FetchLike, isSafeRelative, joinPath, type Load } from "../data/client.js";
import { useBrowserLocation, useDoc, useTrajectory } from "../data/hooks.js";
import { CASE_TABS, type CaseTab, parseRoute, type Route } from "../routing.js";
import { formatDuration, shortId } from "../text/format.js";
import { CaseTimeline } from "./CaseTimeline.js";
import { Assertions, InvariantResults, TrajectoryDiff } from "./Results.js";
import { RunDetail } from "./RunDetail.js";
import { CRUMB_LINK, PageHeader, RunList } from "./RunList.js";
import { Loaded, Unsupported } from "./states.js";
import { cn, Loading, Notice, Pill, statusLabel, Tabs, toneOf, useStableId, Visible } from "./ui.js";
import { WorldDiff } from "./WorldDiff.js";

export interface EvalsViewerProps {
  /** URL of the results directory (holds `index.json` and one dir per run). Relative or absolute. */
  baseUrl: string;
  /** Path the viewer's routes live under, e.g. `/evals/src_1`. */
  basePath: string;
  /** The host's link component; gets a ready href. Defaults to an anchor that calls `navigate`. */
  link?: LinkComponent;
  /** The host's navigation. Defaults to `history.pushState`. */
  navigate?: (href: string) => void;
  /** Current location (path and query). Defaults to `window.location`, kept in sync with popstate. */
  location?: string;
  /** Custom fetch (auth headers, tests). */
  fetch?: FetchLike;
  /** What to tell the reader when files are newer than this viewer. */
  upgradeHint?: string;
  pollMs?: number;
  /**
   * `full` (default) draws the viewer's own page header: breadcrumb, title and status. `embedded` drops it so the
   * host's header names the page; the run metadata, attempt switcher and case tabs stay.
   */
  chrome?: ViewerChrome;
  className?: string;
}

export function EvalsViewer({
  baseUrl,
  basePath,
  link,
  navigate,
  location,
  fetch,
  upgradeHint,
  pollMs,
  chrome,
  className,
}: EvalsViewerProps) {
  const browser = useBrowserLocation();
  const route = parseRoute(location ?? browser, basePath);
  return (
    <ViewerProvider
      baseUrl={baseUrl}
      basePath={basePath}
      {...(link ? { link } : {})}
      {...(navigate ? { navigate } : {})}
      {...(fetch ? { fetch } : {})}
      {...(upgradeHint ? { upgradeHint } : {})}
      {...(pollMs ? { pollMs } : {})}
      {...(chrome ? { chrome } : {})}
    >
      <div className={cn("min-w-0 font-sans text-[14px] text-ink antialiased", className)}>
        <Screen route={route} />
      </div>
    </ViewerProvider>
  );
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case "runs":
      return <RunsScreen page={route.page} />;
    case "run":
      return <RunScreen route={route} />;
    case "case":
      return <CaseScreen route={route} />;
    case "not-found":
      return <NotFound />;
  }
}

function NotFound() {
  const { link: Link } = useViewer();
  const href = useHref();
  return (
    <Notice title="Nothing here">
      This address is not part of the viewer.{" "}
      <Link href={href({ name: "runs" })} className="text-ink underline underline-offset-2">
        Go to the runs
      </Link>
      .
    </Notice>
  );
}

const PAGE = /^index-\d+\.json$/;

const isRunning = (r: { status: string }): boolean => r.status === "running";
const anyRunning = (index: RunsIndex): boolean => index.items.some(isRunning);

/** `<baseUrl><run>/`, refusing ids that would leave the directory. Run dirs are `<run_id>/` (evals/index/v1). */
export function runDir(baseUrl: string, run: string): string | undefined {
  return isSafeRelative(run) && !run.includes("/") ? joinPath(baseUrl, `${run}/`) : undefined;
}

/** Resolves a path from an index or run.json against its directory; undefined when unsafe. */
function rel(dir: string | undefined, path: string | undefined): string | undefined {
  if (!dir || !path) return undefined;
  try {
    return joinPath(dir, path);
  } catch {
    return undefined;
  }
}

/** The directory part of a resolved file URL (`…/cases/x/index.json` to `…/cases/x/`). */
const dirOf = (url: string | undefined): string | undefined =>
  url ? url.slice(0, url.lastIndexOf("/") + 1) : undefined;

function RunsScreen({ page }: { page: string | undefined }) {
  const { baseUrl } = useViewer();
  const file = page && PAGE.test(page) ? page : "index.json";
  // While any run on the page is live, keep the list fresh too.
  const shown = useDoc<RunsIndex>(joinPath(baseUrl, file), "runsIndex", anyRunning);
  return (
    <Loaded
      load={shown}
      what="This results directory"
      missing={{
        title: "No results here yet",
        body: (
          <>
            No <code className="font-mono text-[12px] text-ink">index.json</code> at{" "}
            <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{baseUrl}</span>. Run{" "}
            <code className="font-mono text-[12px] text-ink">viewport-evals run</code>, or{" "}
            <code className="font-mono text-[12px] text-ink">viewport-evals results reindex</code> to rebuild it.
          </>
        ),
      }}
    >
      {(data) => (
        <RunList
          runs={data.items}
          next={data.next && PAGE.test(data.next) ? data.next : null}
          prev={data.prev === undefined ? null : PAGE.test(data.prev) ? data.prev : ""}
        />
      )}
    </Loaded>
  );
}

/** run.json and the run's case index, both polled while the run is `running`. */
function useRun(dir: string | undefined): {
  run: Load<RunFile>;
  cases: Load<CasesIndex>;
  live: boolean;
  runUrl: string | undefined;
} {
  const runUrl = dir ? joinPath(dir, "run.json") : undefined;
  const run = useDoc<RunFile>(runUrl, "run", isRunning);
  const live = run.state === "ok" && run.data.status === "running";
  const casesUrl = run.state === "ok" ? rel(dir, run.data.cases_index ?? "index.json") : undefined;
  const cases = useDoc<CasesIndex>(casesUrl, "casesIndex", live);
  return { run, cases, live, runUrl };
}

function RunScreen({ route }: { route: Extract<Route, { name: "run" }> }) {
  const { baseUrl } = useViewer();
  const dir = runDir(baseUrl, route.run);
  const { run: runLoad, cases } = useRun(dir);
  if (!dir) return <Notice tone="danger" title="Invalid run id" />;
  return (
    <Loaded
      load={runLoad}
      what="This run"
      missing={{
        title: "Run not found",
        body: (
          <>
            No run.json for <Visible text={route.run} className="font-mono text-[12px]" />.
          </>
        ),
      }}
    >
      {(run) =>
        cases.state === "ok" || cases.state === "missing" ? (
          <RunDetail
            run={run}
            cases={cases.state === "ok" ? cases.data.items : []}
            filter={route.status}
            {...(route.tag ? { tag: route.tag } : {})}
          />
        ) : (
          <Loaded load={cases} what="This run's index">
            {() => null}
          </Loaded>
        )
      }
    </Loaded>
  );
}

/** Invariant results from the verdict (`invariants.<name>` assertions) when no invariants file exists. */
export function invariantsFromVerdict(verdict: Verdict | undefined, attempt: number): InvariantResult[] {
  const run = verdict?.runs[attempt - 1];
  return (run?.assertions ?? [])
    .filter((a) => a.name.startsWith("invariants."))
    .map((a) => ({ name: a.name.slice("invariants.".length), passed: a.passed, message: a.message, violations: [] }));
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function CaseScreen({ route }: { route: Extract<Route, { name: "case" }> }) {
  const { baseUrl, link: Link, navigate } = useViewer();
  const href = useHref();
  const idBase = useStableId("vpe-case");
  const rdir = runDir(baseUrl, route.run);
  const { run: runLoad, cases, live } = useRun(rdir);
  // Paths in the case index are relative to that index (which run.json names, `index.json` by default).
  const casesDir =
    dirOf(rel(rdir, runLoad.state === "ok" ? (runLoad.data.cases_index ?? "index.json") : "index.json")) ?? rdir;
  const item = cases.state === "ok" ? cases.data.items.find((c) => c.id === route.case) : undefined;
  // The case dir is the id when it is a safe segment; otherwise only the index knows it.
  const fallbackDir =
    SAFE_SEGMENT.test(route.case) && route.case !== "." && route.case !== ".." ? `cases/${route.case}` : undefined;
  const caseDirPath = item?.dir ?? (cases.state === "ok" || cases.state === "missing" ? fallbackDir : undefined);
  const cdir = rel(casesDir, caseDirPath ? `${caseDirPath.replace(/\/$/, "")}/` : undefined);
  const attemptsUrl = item?.attempts ? rel(casesDir, item.attempts) : rel(cdir, "index.json");
  const verdictUrl = item ? rel(casesDir, item.verdict) : rel(cdir, "verdict.json");
  const attemptsLoad = useDoc<AttemptsIndex>(attemptsUrl, "attemptsIndex", live);
  const verdict = useDoc<Verdict>(verdictUrl, "verdict", live && !item?.verdict);
  const v = verdict.state === "ok" ? verdict.data : undefined;
  const attemptsDir = dirOf(attemptsUrl);

  const attempts: AttemptSummary[] = useMemo(
    () => (attemptsLoad.state === "ok" ? [...attemptsLoad.data.items].sort((a, b) => a.n - b.n) : []),
    [attemptsLoad],
  );
  const current = attempts.find((a) => a.n === route.attempt) ?? attempts[attempts.length - 1];
  const n = current?.n ?? route.attempt ?? 1;
  const attemptLive = live && current?.status === "running";

  const trajectory = useTrajectory(rel(attemptsDir, current?.trajectory), attemptLive);
  const invariantsLoad = useDoc<InvariantsFile>(rel(attemptsDir, current?.invariants), "invariants", attemptLive);
  const worldLoad = useDoc<WorldFile>(rel(attemptsDir, current?.world), "world", attemptLive);
  const diffLoad = useDoc<TrajectoryDiffFile>(rel(attemptsDir, current?.diff), "diff", attemptLive);

  if (!rdir) return <Notice tone="danger" title="Invalid run id" />;
  if (cases.state === "ok" && !item && !cdir)
    return <Notice title="Case not found">This run lists no case with that id.</Notice>;
  if (attemptsLoad.state === "unsupported")
    return <Unsupported found={attemptsLoad.found} supported={attemptsLoad.supported} />;
  if (verdict.state === "unsupported") return <Unsupported found={verdict.found} supported={verdict.supported} />;

  const invariants: InvariantResult[] =
    invariantsLoad.state === "ok" ? invariantsLoad.data.results : invariantsFromVerdict(v, n);
  const failedInvariants = invariants.filter((r) => !r.passed).length;
  const assertions = v?.runs[n - 1]?.assertions ?? [];
  const failedAssertions = assertions.filter((a) => !a.passed).length;
  const worldChanges =
    worldLoad.state === "ok"
      ? Object.values(worldLoad.data.worlds ?? {}).reduce((s, w) => s + (w?.changes?.length ?? 0), 0)
      : undefined;
  const diffChanged = diffLoad.state === "ok" ? diffLoad.data.steps.filter((s) => s.op !== "same").length : undefined;

  const status = attemptLive ? "running" : (v?.status ?? item?.status ?? (live ? "running" : "incomplete"));
  const files = {
    trajectory: current?.trajectory,
    world: current?.world,
    invariants: current?.invariants,
    diff: current?.diff,
  };
  const tj = trajectory.state === "ok" ? trajectory.trajectory : undefined;
  const caseHref = (over: Partial<Extract<Route, { name: "case" }>>): string =>
    href({ name: "case", run: route.run, case: route.case, attempt: n, tab: route.tab, ...over });
  const eventLink = (position: number, children: ReactNode): ReactNode => (
    <Link
      href={caseHref({ tab: "timeline", event: position })}
      className="text-ink underline decoration-border-strong underline-offset-2 hover:decoration-ink"
    >
      {children}
    </Link>
  );
  const badge = (text: string, tone: "danger" | "muted"): ReactNode => (
    <span
      className={cn(
        "rounded-[3px] border px-1.5 font-mono text-[10.5px] font-normal leading-4",
        tone === "danger" ? "border-danger-line bg-danger-soft text-danger-ink" : "border-border text-muted",
      )}
    >
      {text}
    </span>
  );

  const tabs = CASE_TABS.map((id) => {
    const label = {
      timeline: "Timeline",
      world: "World",
      invariants: "Invariants",
      diff: "Diff",
      assertions: "Assertions",
    }[id];
    let meta: ReactNode;
    if (id === "invariants" && invariants.length)
      meta = failedInvariants
        ? badge(`${failedInvariants} failed`, "danger")
        : badge(String(invariants.length), "muted");
    if (id === "assertions" && assertions.length)
      meta = failedAssertions
        ? badge(`${failedAssertions} failed`, "danger")
        : badge(String(assertions.length), "muted");
    if (id === "world" && worldChanges !== undefined) meta = badge(String(worldChanges), "muted");
    if (id === "diff" && diffChanged !== undefined)
      meta = badge(diffChanged ? `${diffChanged} changed` : "same", "muted");
    return { id, label, meta };
  });

  const panel = (tab: CaseTab): ReactNode => {
    switch (tab) {
      case "timeline":
        if (trajectory.state === "loading") return <Loading lines={8} />;
        if (trajectory.state === "unsupported")
          return <Unsupported found={trajectory.found} supported={trajectory.supported} what="This trajectory" />;
        if (trajectory.state === "missing" || !files.trajectory)
          return (
            <Notice title={attemptLive ? "Waiting for the attempt to start" : "No trajectory"}>
              {attemptLive
                ? "Events appear as soon as the writer creates the file."
                : "This attempt stored no trajectory."}
            </Notice>
          );
        if (trajectory.state === "error")
          return (
            <Notice tone="danger" title="Could not load the trajectory">
              {trajectory.message}
            </Notice>
          );
        return (
          <>
            {trajectory.badLines > 0 ? (
              <Notice
                tone="warning"
                title={`${trajectory.badLines} unreadable ${trajectory.badLines === 1 ? "line" : "lines"} in this trajectory`}
                className="mb-3"
              />
            ) : null}
            <CaseTimeline
              trajectory={trajectory.trajectory}
              invariants={invariants}
              costUsd={v?.runs[n - 1]?.stats?.cost_usd ?? null}
              live={attemptLive}
              {...(route.event !== undefined ? { focusEvent: route.event } : {})}
              renderInvariantLink={(_name, children) => (
                <Link
                  href={caseHref({ tab: "invariants", event: undefined })}
                  className="underline decoration-danger-line underline-offset-2 hover:decoration-current"
                >
                  {children}
                </Link>
              )}
            />
          </>
        );
      case "world":
        if (!files.world) return <Notice title="No world">This attempt ran without a simulated world.</Notice>;
        return (
          <Loaded
            load={worldLoad}
            what="This world file"
            missing={{
              title: attemptLive ? "World not written yet" : "No world",
              body: "This attempt has no world file.",
            }}
          >
            {(w) => <WorldDiff world={w} {...(tj ? { trajectory: tj } : {})} renderEventLink={eventLink} />}
          </Loaded>
        );
      case "invariants":
        if (invariantsLoad.state === "unsupported")
          return <Unsupported found={invariantsLoad.found} supported={invariantsLoad.supported} />;
        if (invariantsLoad.state === "loading" && files.invariants) return <Loading />;
        return (
          <InvariantResults results={invariants} {...(tj ? { trajectory: tj } : {})} renderEventLink={eventLink} />
        );
      case "diff":
        if (!files.diff)
          return (
            <Notice title="No baseline">
              This attempt was not compared with a baseline. Replays and imported traces write a diff.
            </Notice>
          );
        return (
          <Loaded
            load={diffLoad}
            what="This diff"
            missing={{ title: "No baseline", body: "This attempt has no diff file." }}
          >
            {(d) => <TrajectoryDiff diff={d} {...(tj ? { trajectory: tj } : {})} renderEventLink={eventLink} />}
          </Loaded>
        );
      case "assertions":
        if (verdict.state === "loading") return <Loading />;
        if (!v)
          return (
            <Notice title={live ? "No verdict yet" : "No verdict"}>
              {live ? "The verdict is written when the case finishes." : "This case has no verdict.json."}
            </Notice>
          );
        return <Assertions assertions={assertions} />;
    }
  };

  return (
    <div className="min-w-0">
      <PageHeader
        crumbs={[
          <Link key="runs" href={href({ name: "runs" })} className={CRUMB_LINK}>
            Eval runs
          </Link>,
          <Link
            key="run"
            href={href({ name: "run", run: route.run, status: "all" })}
            className={cn(CRUMB_LINK, "font-mono text-[12.5px]")}
          >
            {shortId(route.run, 10)}
          </Link>,
        ]}
        title={<Visible text={route.case} className="font-mono text-[20px] tracking-normal" />}
        aside={
          <Pill tone={toneOf(status)}>
            <span
              aria-hidden="true"
              className={cn(
                "h-1.5 w-1.5 rounded-full bg-current",
                status === "running" && "animate-pulse motion-reduce:animate-none",
              )}
            />
            {statusLabel(status).toUpperCase()}
          </Pill>
        }
      >
        {v?.description ? <Visible text={v.description} className="mt-1.5 block text-[14px] text-muted" /> : null}
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px]">
          {attempts.length > 0 ? (
            <nav aria-label="Attempts" className="flex items-center gap-2">
              <span className="text-xs text-muted">Attempt</span>
              <span className="flex items-center rounded-md border border-border bg-surface-2 p-0.5">
                {attempts.map((a) => {
                  const on = a.n === n;
                  return (
                    <Link
                      key={a.n}
                      href={caseHref({ attempt: a.n, event: undefined })}
                      aria-current={on ? "page" : undefined}
                      aria-label={`Attempt ${a.n}, ${statusLabel(a.status)}`}
                      className={cn(
                        "flex items-center gap-1.5 rounded-[3px] px-2.5 py-1 font-mono text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 motion-reduce:transition-none",
                        on ? "bg-surface text-ink shadow-xs" : "text-muted hover:text-ink",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "h-1.5 w-1.5 rounded-full",
                          toneOf(a.status) === "success"
                            ? "bg-success"
                            : toneOf(a.status) === "danger"
                              ? "bg-danger"
                              : toneOf(a.status) === "live"
                                ? "animate-pulse bg-ink"
                                : "bg-border-strong",
                        )}
                      />
                      {a.n}
                    </Link>
                  );
                })}
              </span>
            </nav>
          ) : null}
          {v ? (
            <span className="text-xs text-muted">
              {v.passes} of {v.required} required {v.required === 1 ? "pass" : "passes"} · {v.total}{" "}
              {v.total === 1 ? "run" : "runs"}
              {item?.duration_ms !== undefined ? ` · ${formatDuration(item.duration_ms)}` : ""}
            </span>
          ) : null}
          {v?.tags?.length ? (
            <span className="flex flex-wrap gap-1">
              {v.tags.map((t) => (
                <span
                  key={t}
                  className="rounded-[3px] border border-border px-1.5 font-mono text-[10.5px] leading-4 text-muted"
                >
                  <Visible text={t} />
                </span>
              ))}
            </span>
          ) : null}
        </div>
        {v?.error ? (
          <Notice
            tone="danger"
            title={`${v.status === "error" ? "Error" : "Reason"}: ${v.error.code}`}
            className="mt-3"
          >
            <Visible text={v.error.message} multiline />
          </Notice>
        ) : null}
      </PageHeader>

      <Tabs
        items={tabs}
        selected={route.tab}
        onSelect={(t) => navigate(caseHref({ tab: t, event: t === "timeline" ? route.event : undefined }))}
        label="Case views"
        idBase={idBase}
      />
      <div
        role="tabpanel"
        id={`${idBase}-panel`}
        aria-labelledby={`${idBase}-tab-${route.tab}`}
        tabIndex={0}
        className="pt-4 outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
      >
        {runLoad.state === "unsupported" ? (
          <Unsupported found={runLoad.found} supported={runLoad.supported} />
        ) : (
          panel(route.tab)
        )}
      </div>
    </div>
  );
}
