/**
 * GitHub Actions: an `::error` annotation per failing case (on the case's line in its YAML file), a `::warning` when
 * runs recorded real model calls, and the markdown summary appended to `$GITHUB_STEP_SUMMARY`. The CLI adds this
 * reporter automatically when `GITHUB_ACTIONS=true`.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { loadYaml } from "@viewportai/core/yaml";
import type { Verdict } from "../run/runner.js";
import { failedRuns, headline, recordedText } from "./format.js";
import { formatMarkdown } from "./markdown.js";
import type { Reporter, ReporterOptions, Writer } from "./types.js";

/** Escape a workflow command message (`%`, CR, LF). */
export const escapeData = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/** Escape a workflow command property (also `:` and `,`). */
export const escapeProperty = (s: string): string => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** The 1-based line where case `id` is written in `file`, if it can be found. */
export function caseLine(
  file: string,
  id: string,
  read: (f: string) => string = (f) => readFileSync(f, "utf8"),
): number | undefined {
  try {
    const doc = loadYaml(read(file), { file });
    const value = doc.value as { cases?: Array<{ id?: unknown }> } | null;
    if (value && Array.isArray(value.cases)) {
      const i = value.cases.findIndex((c) => c?.id === id);
      return i < 0 ? undefined : doc.locate(["cases", i])?.line;
    }
    return doc.locate(value && "id" in value ? ["id"] : [])?.line ?? 1;
  } catch {
    return undefined;
  }
}

export function annotation(v: Verdict, line?: number): string | undefined {
  if (v.status !== "fail" && v.status !== "error" && v.status !== "xpass") return undefined;
  const props = [
    v.file !== undefined ? `file=${escapeProperty(v.file)}` : undefined,
    line !== undefined ? `line=${line}` : undefined,
  ]
    .filter((p) => p !== undefined)
    .concat(`title=${escapeProperty(`viewport-evals: ${v.id}`)}`);
  const body = [headline(v)];
  for (const r of failedRuns(v)) for (const a of r.failed.slice(1)) body.push(`${a.name}: ${a.message}`);
  return `::error ${props.join(",")}::${escapeData([...new Set(body)].join("\n"))}`;
}

export function githubReporter(options: ReporterOptions = {}): Reporter {
  const out = options.out ?? (process.stdout as Writer);
  const env = options.env ?? process.env;
  const lines = new Map<string, number | undefined>();
  return {
    name: "github",
    onCaseDone(v) {
      if (v.status !== "fail" && v.status !== "error" && v.status !== "xpass") return;
      let line: number | undefined;
      if (v.file !== undefined) {
        const key = `${v.file}\0${v.id}`;
        if (!lines.has(key)) lines.set(key, caseLine(v.file, v.id));
        line = lines.get(key);
      }
      const a = annotation(v, line);
      if (a) out.write(`${a}\n`);
    },
    onRunEnd(report) {
      const rec = recordedText(report);
      if (rec) out.write(`::warning title=viewport-evals::${escapeData(rec)}\n`);
      const summary = options.path ?? env.GITHUB_STEP_SUMMARY;
      if (summary) appendFileSync(summary, formatMarkdown(report));
    },
  };
}
