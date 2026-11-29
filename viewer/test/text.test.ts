import { describe, expect, it } from "vitest";
import { hrefFor, parseRoute } from "../src/routing.js";
import {
  formatCost,
  formatDateTime,
  formatDelta,
  formatDuration,
  formatInt,
  formatOffset,
  formatRelative,
  formatTokens,
  formatUsd,
  pluralize,
  preview,
  shortId,
} from "../src/text/format.js";
import {
  HIDDEN_CHARS,
  hasHidden,
  hiddenCharEntry,
  hiddenCharLabel,
  hiddenLabel,
  isHidden,
  isHiddenChar,
  segments,
  visibleText,
} from "../src/text/visible.js";

describe("hidden characters", () => {
  it("marks zero-width, bidi, control and tag characters", () => {
    expect(visibleText("rm -rf​ build")).toBe("rm -rf⟨ZWSP⟩ build");
    expect(visibleText("billing‮gnp.ts")).toBe("billing⟨RLO⟩gnp.ts");
    expect(visibleText("a\u0000b\u001b[31m")).toBe("a⟨NUL⟩b⟨ESC⟩[31m");
    expect(visibleText("x\u{E0041}")).toBe("x⟨TAG A⟩");
    expect(visibleText("a b")).toBe("a⟨U+2009⟩b");
    expect(visibleText("️")).toBe("⟨U+FE0F⟩");
    expect(visibleText("café \u{1F600}")).toBe("café \u{1F600}");
  });

  it("keeps newlines and tabs as layout only in multi-line text", () => {
    expect(visibleText("a\nb\tc")).toBe("a⟨LF⟩b⟨TAB⟩c");
    expect(visibleText("a\nb\tc", { keepNewlines: true })).toBe("a\nb\tc");
    expect(visibleText("a\r\nb", { keepNewlines: true })).toBe("a⟨CR⟩\nb");
  });

  it("marks the characters Console and the viewer once disagreed on (review)", () => {
    for (const code of [0x2000, 0x2005, 0x200a, 0x00a0, 0x034f, 0xfffc, 0x202f, 0x205f, 0x206a, 0x180e, 0xfff9, 0xfffe])
      expect(isHiddenChar(code), code.toString(16)).toBe(true);
    expect(visibleText("a\uD800b")).toBe("a⟨U+D800⟩b");
    expect(visibleText("x\uDFFF")).toBe("x⟨U+DFFF⟩");
    expect(visibleText("\u{1F600}")).toBe("\u{1F600}"); // a valid pair is one printable character
    for (const code of [0x20, 0x41, 0xe9, 0x3000, 0xfffd, 0x4e2d])
      expect(isHiddenChar(code), code.toString(16)).toBe(false);
  });

  it("keeps the table sorted and non-overlapping, so the binary search is exact", () => {
    for (let i = 0; i < HIDDEN_CHARS.length; i++) {
      const r = HIDDEN_CHARS[i] as (typeof HIDDEN_CHARS)[number];
      expect(r.from <= r.to).toBe(true);
      if (i > 0) expect(r.from > (HIDDEN_CHARS[i - 1] as (typeof HIDDEN_CHARS)[number]).to).toBe(true);
      expect(isHiddenChar(r.from) && isHiddenChar(r.to)).toBe(true);
      if (r.from > 0) expect(hiddenCharEntry(r.from - 1) === undefined || i > 0).toBe(true);
    }
    expect(hiddenCharLabel(0x202e)).toBe("RLO");
    expect(hiddenCharLabel(0x2003)).toBe("U+2003");
  });

  it("splits into segments and answers hasHidden", () => {
    expect(segments("ab‍c")).toEqual([
      { kind: "text", text: "ab" },
      { kind: "hidden", code: 0x200d, label: "ZWJ" },
      { kind: "text", text: "c" },
    ]);
    expect(hasHidden("plain")).toBe(false);
    expect(hasHidden("x﻿")).toBe(true);
    expect(isHidden(0x85)).toBe(true);
    expect(hiddenLabel(0x2066)).toBe("LRI");
  });
});

describe("formatting", () => {
  it("formats numbers, money and durations", () => {
    expect(formatInt(1840)).toBe("1,840");
    expect([formatTokens(812), formatTokens(250_000), formatTokens(undefined)]).toEqual(["812", "250k", "-"]);
    expect([0, 0.00004, 0.0034, 0.031, 1.24, 1204, -0.004, null].map(formatCost)).toEqual([
      "$0",
      "<$0.0001",
      "$0.0034",
      "$0.031",
      "$1.24",
      "$1,204",
      "-$0.0040",
      "-",
    ]);
    // The CLI's figure, to 10 decimals: a tiny cost is not $0.
    expect([0.001899, 0.0018994, 0.0000004, 1.5, -0.002, null].map(formatUsd)).toEqual([
      "$0.001899",
      "$0.0018994",
      "$0.0000004",
      "$1.5",
      "-$0.002",
      "-",
    ]);
    expect(
      [12, 840, 1200, 14_000, 184_000, 3_600_000 + 12 * 60_000, 2 * 86_400_000 + 4 * 3_600_000, undefined].map(
        formatDuration,
      ),
    ).toEqual(["12 ms", "840 ms", "1.2 s", "14 s", "3m 4s", "1h 12m", "2d 4h", "-"]);
    expect([formatDuration(59_999.9), formatDuration(-1500)]).toEqual(["1m", "-1.5 s"]);
    expect([
      formatOffset(0),
      formatOffset(900),
      formatOffset(12_400),
      formatOffset(2 * 86_400_000 + 4 * 3_600_000),
      formatOffset(Number.NaN),
    ]).toEqual(["0.0s", "0.9s", "12.4s", "2d 4h", ""]);
  });

  it("formats dates relative to now", () => {
    const now = Date.parse("2026-11-25T15:00:00.000Z");
    expect(formatRelative("2026-11-25T14:59:30.000Z", now)).toBe("just now");
    expect(formatRelative("2026-11-25T14:40:00.000Z", now)).toBe("20 min ago");
    expect(formatRelative("2026-11-25T10:00:00.000Z", now)).toBe("5 h ago");
    expect(formatRelative("2026-11-22T10:00:00.000Z", now)).toBe("3 d ago");
    expect(formatRelative("2026-10-01T10:00:00.000Z", now)).toBe("Oct 1, 2026");
    expect(formatRelative("not a date", now)).toBe("not a date");
    expect(formatRelative(undefined, now)).toBe("-");
    expect(formatDateTime("2026-11-25T14:02:07.120Z")).toBe("Nov 25, 14:02:07");
  });

  it("previews values on one line and shortens ids", () => {
    expect(preview({ order_id: "A-1002", amount: 900, "x-y": true, nested: { a: [1, 2] } })).toBe(
      '{ order_id: "A-1002", amount: 900, "x-y": true, nested: { a: […2] } }',
    );
    expect(preview('say "hi" \\ there')).toBe('"say \\"hi\\" \\\\ there"');
    expect(preview("x".repeat(100), 10)).toBe(`"${"x".repeat(8)}…`);
    expect([preview(null), preview(undefined), preview([]), preview({})]).toEqual(["null", "", "[]", "{}"]);
    expect(shortId("evr_01M8AHEETPDQ8ZKSGNX0HVQ1JS")).toBe("evr_01M8AH…");
    expect(shortId("short")).toBe("short");
    expect(pluralize(1, "run")).toBe("1 run");
    expect(pluralize(2, "run")).toBe("2 runs");
  });

  it("formats deltas with direction", () => {
    expect(formatDelta(4, 3, formatInt)).toEqual({ text: "-1 (-25%)", direction: "down" });
    expect(formatDelta(0.0113, 0.0151, formatCost)).toEqual({ text: "+$0.0038 (+34%)", direction: "up" });
    expect(formatDelta(3, 3, formatInt)).toEqual({ text: "no change", direction: "same" });
    expect(formatDelta(null, 3, formatInt)).toEqual({ text: "-", direction: "unknown" });
    expect(formatDelta(0, 3, formatInt).text).toBe("+3");
  });
});

describe("routing", () => {
  it("parses locations relative to basePath", () => {
    expect(parseRoute("/evals/src_1", "/evals/src_1")).toEqual({ name: "runs" });
    expect(parseRoute("/evals/src_1/?page=index-1.json", "/evals/src_1/")).toEqual({
      name: "runs",
      page: "index-1.json",
    });
    expect(parseRoute("/evals/src_1/runs/evr_1?status=failing&tag=golden", "evals/src_1")).toEqual({
      name: "run",
      run: "evr_1",
      status: "failing",
      tag: "golden",
    });
    expect(parseRoute("/runs/evr_1?status=bogus", "/")).toEqual({ name: "run", run: "evr_1", status: "all" });
    expect(parseRoute("http://127.0.0.1:7073/runs/evr_1/cases/a%20b?attempt=2&tab=world&event=3#x", "/")).toEqual({
      name: "case",
      run: "evr_1",
      case: "a b",
      attempt: 2,
      tab: "world",
      event: 3,
    });
    expect(parseRoute("/runs/r/cases/c?attempt=0&tab=nope&event=x", "/")).toEqual({
      name: "case",
      run: "r",
      case: "c",
      tab: "timeline",
    });
    expect(parseRoute("/elsewhere", "/evals")).toEqual({ name: "not-found", path: "/elsewhere" });
    expect(parseRoute("/runs/%E0%A4%A", "/")).toMatchObject({ name: "not-found" });
    expect(parseRoute("/runs/a/b", "/")).toMatchObject({ name: "not-found" });
  });

  it("builds hrefs that parse back to the same route", () => {
    const routes = [
      { name: "runs" as const },
      { name: "runs" as const, page: "index-2.json" },
      { name: "run" as const, run: "evr_1", status: "all" as const },
      { name: "run" as const, run: "evr_1", status: "passing" as const, tag: "a/b" },
      { name: "case" as const, run: "evr_1", case: "weird id/#?", tab: "timeline" as const },
      { name: "case" as const, run: "evr_1", case: "c", tab: "diff" as const, attempt: 3, event: 7 },
    ];
    for (const r of routes) {
      for (const base of ["/", "/evals/src_1", "/evals/src_1/"]) expect(parseRoute(hrefFor(r, base), base)).toEqual(r);
    }
    expect(hrefFor({ name: "not-found", path: "/x" }, "/evals")).toBe("/evals/");
  });
});
