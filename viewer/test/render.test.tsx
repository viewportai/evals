import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CaseTimeline } from "../src/components/CaseTimeline.js";
import { EvalsViewer } from "../src/components/EvalsViewer.js";
import { TrajectoryDiff } from "../src/components/Results.js";
import { ViewerProvider } from "../src/context.js";
import type { Trajectory } from "../src/contract/types.js";
import { parseTrajectoryJsonl } from "../src/data/trajectory.js";
import { dirFetch, enc, FIXTURES, WRITER_SAMPLE } from "./helpers.js";

const FAIL = "evr_01JDR2K9V4N6B3Q8T5Y7H1M0SD";
const PASS = "evr_01JDQ4M7Z3A8K2P9W1C5X6R0TB";
const LIVE = "evr_01JDR9P2D7F4G6J8K0N3Q5S7VW";
const NEWER = "evr_01JDP1V2W3X4Y5Z6A7B8C9D0EF";

function view(location: string, opts: { fetch?: ReturnType<typeof dirFetch>; basePath?: string } = {}) {
  const fetch = opts.fetch ?? dirFetch(FIXTURES);
  const navigate = vi.fn();
  const utils = render(
    <EvalsViewer
      baseUrl="/results/"
      basePath={opts.basePath ?? "/"}
      location={location}
      fetch={fetch}
      navigate={navigate}
    />,
  );
  return { ...utils, fetch, navigate };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("run list", () => {
  it("lists runs newest first with status, git, counts and a link to older runs", async () => {
    view("/");
    const list = await screen.findByRole("list", { name: "Runs" });
    const rows = within(list).getAllByRole("link");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.getAttribute("href")).toBe(`/runs/${LIVE}`);
    expect(rows[0]?.textContent).toContain("running");
    expect(rows[1]?.textContent).toContain("feat/refund-limits");
    expect(rows[1]?.textContent).toContain("2/5");
    expect(rows[1]?.textContent).toContain("2 failed");
    expect(screen.getByText("1 running")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Older runs" }).getAttribute("href")).toBe("/?page=index-1.json");
  });

  it("pages to older runs and back", async () => {
    view("/?page=index-1.json");
    const list = await screen.findByRole("list", { name: "Runs" });
    expect(within(list).getAllByRole("link")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Newer runs" }).getAttribute("href")).toBe("/");
  });

  it("ignores a page parameter that is not an index page", async () => {
    const { fetch } = view("/?page=../../secret.json");
    await screen.findByRole("list", { name: "Runs" });
    expect(fetch.calls.map((c) => c.url)).toContain("/results/index.json");
    expect(fetch.calls.some((c) => c.url.includes("secret"))).toBe(false);
  });

  it("explains an empty results directory", async () => {
    view("/", { fetch: dirFetch("/no/such/dir") });
    expect(await screen.findByText("No results here yet")).toBeTruthy();
  });

  it("routes under a basePath and reports addresses outside it", async () => {
    view("/evals/src_1", { basePath: "/evals/src_1" });
    const list = await screen.findByRole("list", { name: "Runs" });
    expect(within(list).getAllByRole("link")[0]?.getAttribute("href")).toBe(`/evals/src_1/runs/${LIVE}`);
    view("/other", { basePath: "/evals/src_1" });
    expect(screen.getByText("Nothing here")).toBeTruthy();
  });
});

describe("version gating", () => {
  it("shows the newer-version state for a run written by a newer viewport-evals", async () => {
    view(`/runs/${NEWER}`);
    expect(await screen.findByText("Made by a newer viewport-evals (v2)")).toBeTruthy();
  });
});

describe("run detail", () => {
  it("shows failing cases first, with filters by status and tag", async () => {
    view(`/runs/${FAIL}`);
    const list = await screen.findByRole("list", { name: "Cases" });
    const ids = within(list)
      .getAllByRole("link")
      .map((a) => a.querySelector(".font-mono")?.textContent);
    expect(ids).toEqual([
      "escalate-angry-customer",
      "refund-over-limit",
      "refund-partial",
      "coder-billing-tests",
      "refund-happy-path",
    ]);
    expect(screen.getByRole("link", { name: /Failing\s*2/ }).getAttribute("href")).toBe(`/runs/${FAIL}?status=failing`);
    expect(screen.getByRole("link", { name: "golden" }).getAttribute("href")).toBe(`/runs/${FAIL}?tag=golden`);
    expect(screen.getByText("acme")).toBeTruthy();
  });

  it("applies the filters from the location", async () => {
    view(`/runs/${FAIL}?status=failing&tag=golden`);
    const list = await screen.findByRole("list", { name: "Cases" });
    expect(within(list).getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "golden" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("case view", () => {
  const CASE = `/runs/${FAIL}/cases/refund-over-limit`;
  // Result files point at events by position; find issue_refund's in the fixture rather than hardcoding it.
  const refundAt = readFileSync(join(FIXTURES, `${FAIL}/cases/refund-over-limit/attempt-2.trajectory.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(1)
    .findIndex((l) => l.includes('"tool_name":"issue_refund"'));

  it("opens the latest attempt on the timeline, with the violation pinned under its event", async () => {
    view(CASE);
    const events = await screen.findByRole("list", { name: "Events" });
    expect(screen.getByRole("link", { name: "Attempt 2, failed" }).getAttribute("aria-current")).toBe("page");
    expect(within(events).getByText("invariant approval before refund")).toBeTruthy();
    expect(within(events).getAllByText("issue_refund").length).toBeGreaterThan(0);
    expect(screen.getByRole("tab", { name: /Invariants/ }).textContent).toContain("1 failed");
    expect(screen.getByRole("tab", { name: /Diff/ }).textContent).toContain("2 changed");
  });

  it("has ARIA tabs with arrow-key navigation through the host's navigate", async () => {
    const { navigate } = view(CASE);
    const tab = await screen.findByRole("tab", { name: /Timeline/ });
    await screen.findByRole("list", { name: "Events" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(tab.id);
    fireEvent.keyDown(tab, { key: "ArrowRight" });
    expect(navigate).toHaveBeenLastCalledWith(expect.stringContaining("tab=world"));
    fireEvent.keyDown(tab, { key: "End" });
    expect(navigate).toHaveBeenLastCalledWith(expect.stringContaining("tab=assertions"));
    fireEvent.keyDown(tab, { key: "ArrowLeft" });
    expect(navigate).toHaveBeenLastCalledWith(expect.stringContaining("tab=assertions"));
  });

  it("shows world changes grouped by the tool call that made them", async () => {
    view(`${CASE}?tab=world`);
    const section = await screen.findByRole("region", { name: /payments/ });
    expect(within(section).getByText("3 changes by 1 call")).toBeTruthy();
    expect(within(section).getByText("refunds['R-1002']")).toBeTruthy();
    expect(within(section).getByText("charges['ch_1'].status")).toBeTruthy();
    expect(within(section).getByRole("link", { name: "Show in timeline" }).getAttribute("href")).toContain(
      `event=${refundAt}`,
    );
    expect(screen.getByText("No tool call changed this world.")).toBeTruthy();
  });

  it("lists invariant results, failing first, with links to the offending event", async () => {
    view(`${CASE}?tab=invariants`);
    expect(await screen.findByText(/2 of\s+3 held/)).toBeTruthy();
    const panel = screen.getByRole("tabpanel");
    const items = within(panel).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("approval before refund");
    expect(within(panel).getByText(`events[${refundAt}] issue_refund`)).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Show in timeline" }).getAttribute("href")).toContain(
      `event=${refundAt}`,
    );
  });

  it("shows the replay diff: deltas, aligned steps and new violations", async () => {
    view(`${CASE}?tab=diff`);
    expect(await screen.findByText("New invariant violations")).toBeTruthy();
    expect(screen.getByText("Model calls")).toBeTruthy();
    expect(screen.getByText("-1 (-25%)")).toBeTruthy();
    expect(screen.getAllByText("removed").length).toBeGreaterThan(0);
    expect(screen.getByText("Output changed")).toBeTruthy();
    expect(screen.getByText("fixtures/refund-over-limit.fixture.json")).toBeTruthy();
    // The removed step shows the baseline's args; aligned steps show both sides.
    expect(screen.getByText(/action: "issue_refund", amount: 900/)).toBeTruthy();
    expect(screen.getAllByText(/order_id: "A-1002"/).length).toBeGreaterThanOrEqual(2);
  });

  it("shows the verdict's assertions", async () => {
    view(`${CASE}?tab=assertions`);
    expect(await screen.findByText("4 of 6 passed")).toBeTruthy();
    expect(screen.getByText("baseline.tools")).toBeTruthy();
  });

  it("shows empty states for an attempt without world, invariants or diff", async () => {
    view(`/runs/${FAIL}/cases/escalate-angry-customer?tab=world`);
    expect(await screen.findByText("No world")).toBeTruthy();
    view(`/runs/${FAIL}/cases/escalate-angry-customer?tab=diff`);
    expect(await screen.findByText("No baseline")).toBeTruthy();
  });

  it("focuses an event by position from the location", async () => {
    view(`${CASE}?event=${refundAt}`);
    const events = await screen.findByRole("list", { name: "Events" });
    await waitFor(() => expect(within(events).getAllByText("Position").length).toBe(1));
    expect(within(events).getByText(`events[${refundAt}]`)).toBeTruthy();
  });
});

describe("agent text is data, not markup", () => {
  it("renders HTML-looking text and URLs as text, and hidden characters as tokens", async () => {
    const { container } = view(`/runs/${FAIL}/cases/coder-billing-tests`);
    const events = await screen.findByRole("list", { name: "Events" });
    expect(container.querySelector("img")).toBeNull();
    expect(within(events).queryAllByRole("link")).toHaveLength(0);
    expect(within(events).getByText(/onerror="alert\(1\)"/)).toBeTruthy();
    const tokens = Array.from(container.querySelectorAll("abbr")).map((a) => a.textContent);
    expect(tokens).toEqual(expect.arrayContaining(["RLO", "ZWSP"]));
  });

  it("labels truncated fields with their digest and never shows a placeholder as the value", async () => {
    view(`/runs/${FAIL}/cases/coder-billing-tests`);
    const events = await screen.findByRole("list", { name: "Events" });
    const buttons = within(events)
      .getAllByRole("button", { expanded: false })
      .filter((b) => b.hasAttribute("data-row-button"));
    for (const b of buttons) fireEvent.click(b);
    const chips = screen.getAllByText("Truncated");
    expect(chips.length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText(/Only the first .* characters arrived\./)).toBeTruthy();
    expect(screen.getAllByText("Not shown, too large.")).toHaveLength(2);
    expect(screen.getByText("sha256:9a0b5c2f7e1d4a3b8c6f0e2d1a9b7c5e3f1d0a8b6c4e2f0a9b8c7d6e5f4a3b2c")).toBeTruthy();
    // error.message is not placed at a field: the event-level note lists it.
    const note = document.querySelector("[data-truncated-note]");
    expect(note?.textContent).toContain("error.message");
  });
});

describe("multi-episode case", () => {
  it("shows episode bands, collapsed waits with active and elapsed time, and a virtual/wall toggle", async () => {
    view(`/runs/${PASS}/cases/booking-deposit-reminder`);
    const events = await screen.findByRole("list", { name: "Events" });
    expect(within(events).getByText("Episode 1")).toBeTruthy();
    expect(within(events).getByText("Episode 3")).toBeTruthy();
    expect(within(events).getByText("Suspended 2h 14m")).toBeTruthy();
    expect(within(events).getByText("console:dana").parentElement?.textContent).toBe("approved by console:dana");
    expect(within(events).getByText("advance 2d")).toBeTruthy();
    expect(within(events).getAllByText("recovered")).toHaveLength(1);
    expect(within(events).getAllByText(/resumed/)).toHaveLength(2);
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText("Elapsed")).toBeTruthy();
    expect(screen.getByText("1 repeated event dropped by id (at-least-once writes).")).toBeTruthy();
    const wall = screen.getByRole("radio", { name: "Wall time" }) as HTMLInputElement;
    expect((screen.getByRole("radio", { name: "Virtual time" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(wall);
    expect(wall.checked).toBe(true);
    expect(screen.getByText("Wall")).toBeTruthy();
  });
});

describe("live runs", () => {
  it("polls every 2 s while running, resumes the trajectory with Range, and stops when the run ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const caseDir = `${LIVE}/cases/refund-over-limit`;
    const full = readFileSync(join(FIXTURES, "../live/refund-over-limit.jsonl"), "utf8").split("\n").filter(Boolean);
    let shown = 4;
    let status = "running";
    const fetch = dirFetch(FIXTURES, {
      override: (rel) => {
        if (rel === `${caseDir}/attempt-1.trajectory.jsonl`)
          return enc(`${full.slice(0, 1 + shown).join("\n")}\n{"type":"mo`);
        if (rel === `${LIVE}/run.json`) {
          const run = JSON.parse(readFileSync(join(FIXTURES, `${LIVE}/run.json`), "utf8"));
          return enc(JSON.stringify({ ...run, status }));
        }
        return undefined;
      },
    });
    render(
      <EvalsViewer baseUrl="/results/" basePath="/" location={`/runs/${LIVE}/cases/refund-over-limit`} fetch={fetch} />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("live")).toBeTruthy();
    const rowsBefore = screen.getAllByRole("button").filter((b) => b.hasAttribute("data-row-button")).length;
    expect(rowsBefore).toBe(4);

    shown = 7;
    const before = fetch.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const tick = fetch.calls.slice(before);
    const trj = tick.filter((c) => c.url.endsWith("attempt-1.trajectory.jsonl"));
    expect(trj).toHaveLength(1);
    expect(trj[0]?.range).toMatch(/^bytes=\d+-$/);
    expect(tick.some((c) => c.url.endsWith(`${LIVE}/run.json`))).toBe(true);
    expect(tick.some((c) => c.url.endsWith(`${LIVE}/index.json`))).toBe(true);
    expect(tick.some((c) => c.url.endsWith(`${caseDir}/index.json`))).toBe(true);
    expect(screen.getAllByRole("button").filter((b) => b.hasAttribute("data-row-button"))).toHaveLength(7);

    status = "passed";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const settled = fetch.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fetch.calls.length).toBe(settled);
  });
});

describe("evals writer output", () => {
  it("renders the writer's sample: runs, cases, and a violation pinned by position", async () => {
    view("/", { fetch: dirFetch(WRITER_SAMPLE) });
    const list = await screen.findByRole("list", { name: "Runs" });
    expect(within(list).getAllByRole("link")).toHaveLength(2);
    view("/runs/evr_01M8AHEETPDQ8ZKSGNX0HVQ1JS/cases/refund-twice?attempt=2", { fetch: dirFetch(WRITER_SAMPLE) });
    const events = await screen.findByRole("list", { name: "Events" });
    expect(within(events).getByText("invariant one refund per order")).toBeTruthy();
    expect(within(events).getByText("#3")).toBeTruthy();
  });

  it("shows a skipped case's reason", async () => {
    view("/runs/evr_01M8AHEETPDQ8ZKSGNX0HVQ1JS/cases/skipped?tab=assertions", { fetch: dirFetch(WRITER_SAMPLE) });
    expect(await screen.findByText("No assertions")).toBeTruthy();
  });
});

describe("CaseTimeline on its own (Console sessions)", () => {
  const trajectory: Trajectory = parseTrajectoryJsonl(
    readFileSync(join(FIXTURES, `${FAIL}/cases/refund-over-limit/attempt-2.trajectory.jsonl`), "utf8"),
  );

  it("renders without a provider, moves focus with arrow keys, and collapses spans", () => {
    render(<CaseTimeline trajectory={trajectory} />);
    const rows = screen.getAllByRole("button").filter((b) => b.hasAttribute("data-row-button"));
    rows[0]?.focus();
    fireEvent.keyDown(rows[0] as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(rows[1] as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(rows[rows.length - 1]);
    fireEvent.click(rows[1] as HTMLElement);
    expect(rows[1]?.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse agent support" }));
    expect(screen.getAllByRole("button").filter((b) => b.hasAttribute("data-row-button"))).toHaveLength(1);
  });

  it("shows started_at as time since the run start, and the position only for events without one", () => {
    // The shape Console gets from a daemon session: timestamps on messages, tools and models, none on approvals.
    render(
      <CaseTimeline
        trajectory={{
          started_at: "2026-11-27T10:00:00.000Z",
          events: [
            { type: "message", role: "user", content: "refund it", started_at: "2026-11-27T10:00:00.400Z" },
            {
              type: "tool_call",
              call_id: "c1",
              tool_name: "refund",
              args: {},
              started_at: "2026-11-27T10:00:02.000Z",
              latency_ms: 300,
            },
            { type: "approval", approval_id: "a1", tool_name: "refund", decision: "ask", status: "approved" },
            { type: "message", role: "assistant", content: "done", started_at: "2026-11-27T10:01:05.000Z" },
          ],
        }}
      />,
    );
    const events = screen.getByRole("list", { name: "Events" });
    expect(within(events).getByText("0.4s")).toBeTruthy();
    expect(within(events).getByText("2.0s")).toBeTruthy();
    expect(within(events).getByText("1m 5s")).toBeTruthy();
    expect(within(events).queryByText("#0")).toBeNull();
    expect(within(events).queryByText("#1")).toBeNull();
    expect(within(events).getByText("#2").getAttribute("title")).toBe("events[2], no recorded time");
    expect(within(events).getByText("Policy: ask a human · approved")).toBeTruthy();
  });

  it("shows a policy-allowed wait as allowed with no human, in the success tone", () => {
    const at = (s: number): string => new Date(Date.UTC(2026, 10, 27, 10, 0, s)).toISOString();
    const gap = (status: string, by: string) => {
      const { unmount } = render(
        <CaseTimeline
          trajectory={{
            started_at: at(0),
            events: [
              { type: "suspend", wait_id: "a1", reason: "approval", started_at: at(1) },
              { type: "approval", approval_id: "a1", decision: "allow", status, decided_by: by, started_at: at(2) },
              { type: "resume", wait_id: "a1", started_at: at(3) },
            ],
          }}
        />,
      );
      return { unmount };
    };
    const allowed = gap("allowed", "policy");
    const label = screen.getAllByText("allowed (no human)").find((el) => el.closest("[class*='text-success-ink']"));
    expect(label).toBeTruthy();
    expect(screen.queryByText("approved")).toBeNull();
    allowed.unmount();
    gap("denied", "slack:U1");
    expect(screen.getAllByText("denied").some((el) => el.closest("[class*='text-danger-ink']"))).toBe(true);
  });

  it("scrolls the case tabs inside their own row at phone width", async () => {
    view(`/runs/${FAIL}/cases/refund-over-limit?attempt=2`);
    const list = await screen.findByRole("tablist", { name: "Case views" });
    const tabs = within(list).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.replace(/\d.*$/, ""))).toEqual([
      "Timeline",
      "World",
      "Invariants",
      "Diff",
      "Assertions",
    ]);
    // The row owns its overflow (scrolls sideways, never widens the page) and tabs never shrink or wrap.
    expect(list.className).toMatch(/\boverflow-x-auto\b/);
    expect(list.className).toMatch(/\bmin-w-0\b/);
    expect(list.className).toMatch(/\bmax-w-full\b/);
    for (const t of tabs) expect(t.className).toMatch(/\bshrink-0\b.*\bwhitespace-nowrap\b/);
    // At 390 px the row is narrower than its tabs: the hidden end fades, and the fade moves as it scrolls.
    Object.defineProperty(list, "clientWidth", { configurable: true, value: 358 });
    Object.defineProperty(list, "scrollWidth", { configurable: true, value: 600 });
    fireEvent.scroll(list);
    expect(list.getAttribute("data-overflow-end")).toBe("true");
    expect(list.hasAttribute("data-overflow-start")).toBe(false);
    list.scrollLeft = 242;
    fireEvent.scroll(list);
    expect(list.getAttribute("data-overflow-start")).toBe("true");
    expect(list.hasAttribute("data-overflow-end")).toBe(false);
    // Arrow keys still move along the row, including to tabs scrolled out of view.
    tabs[0]?.focus();
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: "End" });
    expect(document.activeElement).toBe(tabs[4]);
  });

  it("says when a live session has no events yet", () => {
    render(<CaseTimeline trajectory={{ events: [] }} live />);
    expect(screen.getByText("Waiting for the first event")).toBeTruthy();
  });
});

describe("TrajectoryDiff on its own", () => {
  it("labels imported baselines and tolerates missing baseline args", () => {
    render(
      <TrajectoryDiff
        diff={{
          baseline: { source: "imported:langfuse:tr_8f2a91c4" },
          steps: [{ op: "removed", tool: "request_approval", baseline: 5 }],
          deltas: {},
        }}
      />,
    );
    expect(screen.getByText("langfuse trace tr_8f2a91c4")).toBeTruthy();
    expect(screen.getByText("request_approval")).toBeTruthy();
  });

  it("renders a diff without a trajectory and with unknown deltas", () => {
    render(
      <ViewerProvider>
        <TrajectoryDiff
          diff={{
            steps: [{ op: "added", tool: "send_email", candidate: 2 }],
            deltas: { cost_usd: { baseline: null, candidate: 0.01 } },
            output: { same: true },
          }}
        />
      </ViewerProvider>,
    );
    expect(screen.getByText("1 added")).toBeTruthy();
    expect(screen.getByText("Output unchanged")).toBeTruthy();
  });
});

describe("chrome", () => {
  it("draws its own page header by default and leaves it to the host when embedded", async () => {
    const full = view(`/runs/${FAIL}/cases/refund-over-limit?attempt=2`);
    await screen.findByRole("tablist", { name: "Case views" });
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
    full.unmount();

    render(
      <EvalsViewer
        baseUrl="/results/"
        basePath="/"
        location={`/runs/${FAIL}/cases/refund-over-limit?attempt=2`}
        fetch={dirFetch(FIXTURES)}
        navigate={vi.fn()}
        chrome="embedded"
      />,
    );
    await screen.findByRole("tablist", { name: "Case views" });
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    // Content under the title stays: the status pill, the attempt switcher and the tabs.
    expect(await screen.findByRole("navigation", { name: "Attempts" })).toBeTruthy();
    expect(await screen.findByText(/^FAIL/)).toBeTruthy();
  });

  it("drops the run list title when embedded", async () => {
    render(<EvalsViewer baseUrl="/results/" basePath="/" location="/" fetch={dirFetch(FIXTURES)} chrome="embedded" />);
    await screen.findByRole("list", { name: "Runs" });
    expect(screen.queryByRole("heading", { name: "Eval runs" })).toBeNull();
    // The aside stays: the running count.
    expect(screen.getByText("1 running")).toBeTruthy();
  });

  it("keeps a live run's status and polling notice when embedded", async () => {
    render(
      <EvalsViewer
        baseUrl="/results/"
        basePath="/"
        location={`/runs/${LIVE}`}
        fetch={dirFetch(FIXTURES)}
        chrome="embedded"
      />,
    );
    expect(await screen.findByText("updating every 2 s")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });
});

describe("attempt cost", () => {
  it("shows the verdict's priced cost, as the CLI prints it, when the events carry none", async () => {
    const dir = `${FAIL}/cases/refund-over-limit`;
    const strip = (line: string): string => {
      if (!line.trim()) return line;
      const e = JSON.parse(line) as { usage?: Record<string, unknown> };
      if (e.usage) delete e.usage.cost_usd;
      return JSON.stringify(e);
    };
    const fetch = dirFetch(FIXTURES, {
      override: (rel) => {
        if (rel === `${dir}/attempt-2.trajectory.jsonl`)
          return enc(readFileSync(join(FIXTURES, rel), "utf8").split("\n").map(strip).join("\n"));
        if (rel === `${dir}/verdict.json`) {
          const v = JSON.parse(readFileSync(join(FIXTURES, rel), "utf8")) as { runs: Array<{ stats: object }> };
          const run = v.runs[1] as { stats: Record<string, unknown> };
          run.stats = { ...run.stats, cost_usd: 0.001899 };
          return enc(JSON.stringify(v));
        }
        return undefined;
      },
    });
    view(`/runs/${dir}?attempt=2`, { fetch });
    const cost = await screen.findByText("$0.001899");
    expect(cost.previousElementSibling?.textContent).toBe("Cost");
  });
});
