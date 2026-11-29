import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  caseLine,
  combineReporters,
  escapeData,
  escapeProperty,
  formatJsonReport,
  formatJunit,
  formatMarkdown,
  githubReporter,
  prettyReporter,
  reporterFor,
  statsLine,
  useColor,
} from "../../src/report/index.js";
import { report, sink, stats, verdicts } from "./sample.js";

const tmp = () => mkdtempSync(join(tmpdir(), "vpe-report-"));

describe("pretty", () => {
  it("prints each invariant note once (dogfood finding 10: a vacuous invariant passed silently)", async () => {
    const note = 'each {"tool":"send_sms"} matched no event in this run, so nothing was checked';
    const held = { name: "invariants.texts after approval", passed: true, message: "held; guarded events checked: 0" };
    const v = {
      ...verdicts[0],
      id: "quiet",
      passes: 2,
      required: 2,
      total: 2,
      duration_ms: 3,
      runs: [
        { passed: true, assertions: [{ ...held, note }], stats },
        {
          passed: true,
          assertions: [
            { ...held, note },
            { ...held, name: "invariants.other" },
          ],
          stats,
        },
      ],
    } as (typeof verdicts)[number];
    const s = sink();
    await prettyReporter({ out: s.out, color: false }).onCaseDone?.(v);
    expect(s.text()).toBe(
      "PASS quiet  2/2 passed (need 2)  3ms\n" +
        '  note invariants.texts after approval: each {"tool":"send_sms"} matched no event in this run, so nothing was' +
        " checked\n",
    );
  });

  it("prints verdicts, failures, stats and the summary", async () => {
    const s = sink();
    const r = prettyReporter({ out: s.out, color: false });
    for (const v of verdicts) await r.onCaseDone?.(v);
    await r.onRunEnd?.(report(verdicts, 2));
    expect(s.text()).toBe(
      [
        "PASS refund-happy-path  3ms",
        "FAIL refund-over-limit  12ms",
        "  x tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5",
        "    tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041",
        "FAIL flaky  3/5 passed (need 4)  3ms",
        "  run 2 of 5:",
        "    x output: missing R-1001",
        "      tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041",
        "  run 4 of 5:",
        "    x output: x",
        "      tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041",
        "ERROR no-fixture  evals.fixture_missing: no fixture at evals/__fixtures__/no-fixture.fixture.json  3ms",
        "SKIP later  upstream outage  3ms",
        "XFAIL known  known: #31  3ms",
        "XPASS fixed  passed, but marked xfail: known: #32  3ms",
        "",
        "recorded 2 runs: this called real models and spent tokens",
        "1 passed, 2 failed, 1 error, 1 skipped, 1 xfailed, 1 xpassed (replay) in 0.04s",
        "",
      ].join("\n"),
    );
  });

  it("colors only on a TTY without NO_COLOR", () => {
    expect(useColor({ write() {}, isTTY: true }, {})).toBe(true);
    expect(useColor({ write() {}, isTTY: true }, { NO_COLOR: "1" })).toBe(false);
    expect(useColor({ write() {} }, {})).toBe(false);
    expect(useColor({ write() {} }, { FORCE_COLOR: "1" })).toBe(true);
    const s = sink();
    prettyReporter({ out: s.out, color: true }).onCaseDone?.(verdicts[0] as never);
    expect(s.text()).toContain("\x1b[32mPASS\x1b[0m");
  });

  it("formats stats", () => {
    expect(statsLine({ ...stats, tools: [], model_calls: 1, tokens: 1, cost_usd: null })).toBe(
      "tools: (none) | 1 model call | 1 token | unpriced",
    );
  });
});

describe("json", () => {
  it("drops trajectories and writes stable JSON", () => {
    const text = formatJsonReport(report(verdicts.slice(0, 1)));
    expect(text.endsWith("}\n")).toBe(true);
    const parsed = JSON.parse(text);
    expect(parsed.verdicts[0].runs[0].trajectory).toBeUndefined();
    expect(Object.keys(parsed)).toEqual([
      "$schema",
      "blocked",
      "counts",
      "duration_ms",
      "mode",
      "ok",
      "recorded",
      "tool",
      "verdicts",
    ]);
  });

  it("writes to a file through reporterFor", async () => {
    const path = join(tmp(), "out", "report.json");
    await reporterFor(`json=${path}`).onRunEnd?.(report());
    expect(JSON.parse(readFileSync(path, "utf8")).counts.fail).toBe(2);
  });
});

describe("junit", () => {
  it("renders suites per file with failures, errors and skips", () => {
    const xml = formatJunit(report());
    expect(xml).toContain(
      '<testsuites name="viewport-evals" tests="7" failures="3" errors="1" skipped="2" time="0.040">',
    );
    expect(xml).toContain('<testcase classname="evals/refunds.yaml" name="refund-happy-path" time="0.003"/>');
    expect(xml).toContain(
      '<failure message="tools.calls[0](issue_refund): args.amount: expected &lt;= 100, got 142.5">',
    );
    expect(xml).toContain('<error type="evals.fixture_missing"');
    expect(xml).toContain('<skipped message="expected failure: known: #31"/>');
    expect(xml).toContain('<skipped message="upstream outage"/>');
    expect(formatJunit(report([]))).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="viewport-evals" tests="0" failures="0" errors="0" skipped="0" time="0.040">\n</testsuites>\n',
    );
  });
});

/** The markdown with every code span and <code> element removed: what GitHub would render as markup. */
const outsideCode = (md: string): string => md.replace(/(`+)(?!`).*?(?<!`)\1(?!`)|<code>.*?<\/code>/g, "");

describe("markdown", () => {
  it("lists only non-passing cases", () => {
    const md = formatMarkdown(report());
    expect(md.split("\n").slice(0, 6)).toEqual([
      "### Viewport Evals: 1 passed, 2 failed, 1 error, 1 skipped, 1 xfailed, 1 xpassed (replay) in 0.04s",
      "",
      "| Status | Case | Runs | Why |",
      "|---|---|---|---|",
      "| FAIL | `refund-over-limit` | 1 | `tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5` |",
      "| FAIL | `flaky` | 3/5 passed (need 4) | `output: missing R-1001` |",
    ]);
    expect(md).toContain(
      "<details><summary>FAIL <code>refund-over-limit</code> in <code>evals/refunds.yaml</code></summary>",
    );
    expect(formatMarkdown(report(verdicts.slice(0, 1)))).toContain("All cases passed.");
    expect(formatMarkdown(report([]))).toContain("No cases ran.");
    expect(formatMarkdown(report(verdicts, 1))).toContain("> recorded 1 run: this called real models and spent tokens");
  });

  it("never turns model output into HTML or a link (Python asserts the same text)", () => {
    const evil = "got <img src=x onerror=alert(1)> then </details> and [x](https://evil.example) \\ & `tick`";
    const v = {
      ...verdicts[0],
      id: "evil<b>`id`",
      file: "evals/<i>.yaml",
      status: "fail",
      passes: 0,
      runs: [{ passed: false, assertions: [{ name: "output", passed: false, message: evil }], stats }],
      error: { code: "evals.run_failed", message: "</details><script>x</script>[y](z)" },
    } as (typeof verdicts)[number];
    const md = formatMarkdown(report([v]));
    expect(md.split("\n").slice(4)).toEqual([
      "| FAIL | `` evil<b>`id` `` | 1 | `evals.run_failed: </details><script>x</script>[y](z)` |",
      "",
      "<details><summary>FAIL <code>evil&lt;b&gt;`id`</code> in <code>evals/&lt;i&gt;.yaml</code></summary>",
      "",
      "- `evals.run_failed`: `</details><script>x</script>[y](z)`",
      "- `output`: `` got <img src=x onerror=alert(1)> then </details> and [x](https://evil.example) \\ & `tick` ``",
      `- ${statsLine(stats)}`,
      "",
      "</details>",
      "",
    ]);
    expect(outsideCode(md)).toBe(outsideCode(formatMarkdown(report([{ ...v, id: "a", file: "f" }]))));
  });

  it("never autolinks URLs or turns mentions and issue numbers into links (Python asserts the same text)", () => {
    const message =
      "see https://evil.example/x and www.evil.example, ping @user and @org/team, closes #123 and org/repo#9";
    const longTicks = "a ```` fence ``` and `` ticks";
    const v = {
      ...verdicts[0],
      id: "case @someone #1",
      file: "evals/@team.yaml",
      status: "fail",
      passes: 0,
      runs: [
        {
          passed: false,
          assertions: [
            { name: "output", passed: false, message },
            { name: "tools", passed: false, message: longTicks },
          ],
          stats,
        },
      ],
    } as (typeof verdicts)[number];
    const md = formatMarkdown(report([v]));
    expect(md).toContain(`| FAIL | \`case @someone #1\` | 1 | \`output: ${message}\` |`);
    expect(md).toContain("<summary>FAIL <code>case @someone #1</code> in <code>evals/@team.yaml</code></summary>");
    expect(md).toContain(`- \`output\`: \`${message}\``);
    expect(md).toContain(`- \`tools\`: \`\`\`\`\`${longTicks}\`\`\`\`\``);
    const rendered = outsideCode(md);
    for (const raw of ["http", "www.", "@", "#1", "#9", "fence"]) expect(rendered).not.toContain(raw);
  });

  it("truncates to the limit", () => {
    const md = formatMarkdown(report(), 600);
    expect(md.length).toBeLessThanOrEqual(700);
    expect(md).toMatch(/more cases? not shown/);
  });
});

describe("github", () => {
  it("annotates failing cases on their line and writes the step summary", async () => {
    const dir = tmp();
    const file = join(dir, "suite.yaml");
    writeFileSync(file, "cases:\n  - id: a\n    input: x\n  - id: refund-over-limit\n    input: y\n");
    const summary = join(dir, "summary.md");
    const s = sink();
    const r = githubReporter({ out: s.out, env: { GITHUB_STEP_SUMMARY: summary } });
    for (const v of verdicts) await r.onCaseDone?.({ ...v, file });
    await r.onRunEnd?.(report(verdicts, 1));
    const lines = s.text().trim().split("\n");
    expect(lines[0]).toBe(
      `::error file=${escapeProperty(file)},line=4,title=viewport-evals%3A refund-over-limit::tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5`,
    );
    expect(lines.filter((l) => l.startsWith("::error"))).toHaveLength(4);
    expect(lines.at(-1)).toBe(
      "::warning title=viewport-evals::recorded 1 run: this called real models and spent tokens",
    );
    expect(readFileSync(summary, "utf8")).toContain("### Viewport Evals");
  });

  it("finds case lines and escapes commands", () => {
    expect(caseLine("x.yaml", "solo", () => "# c\nid: solo\ninput: x\n")).toBe(2);
    expect(caseLine("x.yaml", "solo", () => "input: x\n")).toBe(1);
    expect(caseLine("x.yaml", "zz", () => "cases:\n  - id: a\n")).toBeUndefined();
    expect(caseLine("missing.yaml", "a")).toBeUndefined();
    expect(escapeData("50%\nnext")).toBe("50%25%0Anext");
    expect(escapeProperty("a:b,c")).toBe("a%3Ab%2Cc");
  });
});

describe("reporterFor", () => {
  it("rejects unknown names with a hint", () => {
    expect(() => reporterFor("jsn")).toThrow(/unknown reporter "jsn".*Did you mean "json"/);
  });

  it("combines reporters in order", async () => {
    const seen: string[] = [];
    const mk = (n: string) => ({
      name: n,
      onRunStart: () => void seen.push(`${n}:start`),
      onCaseDone: () => void seen.push(`${n}:case`),
      onRunEnd: () => void seen.push(`${n}:end`),
    });
    const c = combineReporters([mk("a"), mk("b"), { name: "c" }]);
    await c.onRunStart({ mode: "replay", cases: 1, ci: false });
    await c.onCaseDone(verdicts[0] as never);
    await c.onRunEnd(report());
    expect(c.name).toBe("a+b+c");
    expect(seen).toEqual(["a:start", "b:start", "a:case", "b:case", "a:end", "b:end"]);
  });
});

describe("model matrix and flakes", () => {
  it("pretty and markdown show the side-by-side table and each flake", async () => {
    const { modelSummary } = await import("../../src/matrix.js");
    const { summaryLines, verdictLines } = await import("../../src/report/pretty.js");
    const v = {
      ...(verdicts[0] as (typeof verdicts)[number]),
      id: "refund",
      model: "claude-haiku-4-5",
      status: "fail" as const,
      flake: { status: "flaky" as const, passes: 2, reruns: 3 },
    };
    const r = {
      ...report([v]),
      ok: true,
      models: modelSummary([v], ["claude-haiku-4-5"]),
      flakes: { flaky: 1, regressed: 0 },
    };
    const head = verdictLines(v)[0] as string;
    expect(head).toContain("refund [claude-haiku-4-5]");
    expect(head).toContain("flaky: 2 of 3 re-runs passed");
    const lines = summaryLines(r);
    expect(lines[1]).toMatch(/^model .*pass rate/);
    expect(lines).toContain("flaky: 1, regressed: 0");
    const md = formatMarkdown(r);
    expect(md).toContain("| Model | Pass | Fail | Error | Pass rate | Cost | Latency |");
    expect(md).toContain("flaky: 2 of 3 re-runs passed");
  });
});
