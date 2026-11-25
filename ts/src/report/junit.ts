/**
 * JUnit XML, one `<testsuite>` per case file. `fail` and `xpass` are `<failure>`, `error` is `<error>`, `skip` and
 * `xfail` are `<skipped>`.
 */
import type { Report, Verdict } from "../run/runner.js";
import { emit, failedRuns, headline, statsLine } from "./format.js";
import type { Reporter, ReporterOptions } from "./types.js";

const xml = (s: string): string =>
  s
    .replace(/[^\t\n\r\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const secs = (ms: number | undefined): string => ((ms ?? 0) / 1000).toFixed(3);

function details(v: Verdict): string {
  const lines: string[] = [];
  for (const r of failedRuns(v, Number.POSITIVE_INFINITY)) {
    if (v.total > 1) lines.push(`run ${r.index} of ${v.total}:`);
    for (const a of r.failed) lines.push(`x ${a.name}: ${a.message}`);
    lines.push(statsLine(r.run.stats));
  }
  return lines.join("\n");
}

function testcase(v: Verdict): string {
  const open = `    <testcase classname="${xml(v.file ?? "cases")}" name="${xml(v.id)}" time="${secs(v.duration_ms)}"`;
  switch (v.status) {
    case "pass":
      return `${open}/>`;
    case "skip":
    case "xfail":
      return `${open}>\n      <skipped message="${xml(v.status === "xfail" ? `expected failure${v.reason ? `: ${v.reason}` : ""}` : (v.reason ?? "skipped"))}"/>\n    </testcase>`;
    case "error":
      return `${open}>\n      <error type="${xml(v.error?.code ?? "error")}" message="${xml(v.error?.message ?? "")}"/>\n    </testcase>`;
    default:
      return `${open}>\n      <failure message="${xml(headline(v))}">${xml(details(v))}</failure>\n    </testcase>`;
  }
}

export function formatJunit(report: Report): string {
  const groups = new Map<string, Verdict[]>();
  for (const v of report.verdicts) {
    const k = v.file ?? "cases";
    groups.set(k, [...(groups.get(k) ?? []), v]);
  }
  const count = (vs: readonly Verdict[], ...s: string[]) => vs.filter((v) => s.includes(v.status)).length;
  const suites = [...groups].map(([file, vs]) => {
    const time = vs.reduce((n, v) => n + (v.duration_ms ?? 0), 0);
    const attrs = `name="${xml(file)}" tests="${vs.length}" failures="${count(vs, "fail", "xpass")}" errors="${count(vs, "error")}" skipped="${count(vs, "skip", "xfail")}" time="${secs(time)}"`;
    return `  <testsuite ${attrs}>\n${vs.map(testcase).join("\n")}\n  </testsuite>`;
  });
  const c = report.counts;
  const total = report.verdicts.length;
  const head = `<testsuites name="viewport-evals" tests="${total}" failures="${c.fail + c.xpass}" errors="${c.error}" skipped="${c.skip + c.xfail}" time="${secs(report.duration_ms)}">`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n${head}\n${suites.join("\n")}${suites.length ? "\n" : ""}</testsuites>\n`;
}

export function junitReporter(options: ReporterOptions = {}): Reporter {
  return { name: "junit", onRunEnd: (report) => emit(formatJunit(report), options) };
}
