/** `viewport-evals run`: load cases, run them in a mode, report, and optionally accept placeholders or watch. */
import { type FSWatcher, watch } from "node:fs";
import { resolve, sep } from "node:path";
import { loadCases } from "../case/files.js";
import type { LoadedCase } from "../case/load.js";
import { loadConfig, type ResolvedConfig } from "../config.js";
import { showPath } from "../paths.js";
import { combineReporters, prettyReporter, reporterFor } from "../report/index.js";
import { type ResultsReporter, resultsEnabled, resultsReporter } from "../report/results/reporter.js";
import type { Reporter } from "../report/types.js";
import { resolveMode } from "../run/mode.js";
import { defaultMode, isCi, MODES, type Mode, type Report, runCases } from "../run/runner.js";
import { acceptPlaceholders } from "./accept.js";
import { parse, positiveInt } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";

/** `--model a,b --model c` to `["a", "b", "c"]`, first occurrence kept. */
export const modelList = (values: readonly string[]): string[] => [
  ...new Set(
    values
      .flatMap((v) => v.split(","))
      .map((m) => m.trim())
      .filter((m) => m !== ""),
  ),
];

export const RUN_HELP = `Usage: viewport-evals run [globs...] [options]

Run YAML cases (default: the config's \`cases\`, else evals/**/*.yaml).

Options:
  --mode <mode>          auto (local default), replay (CI default), record, rescore, live
  --rerecord             same as --mode record
  --tag <tag>            only cases with this tag (repeatable)
  --exclude-tag <tag>    skip cases with this tag (repeatable)
  --grep <pattern>       only cases whose id or description matches (JavaScript regex)
  --reporter <name[=path]>  pretty, json, junit, markdown, github, or a score exporter: langfuse, braintrust,
                         langsmith, phoenix, otel (repeatable; keys from each platform's environment variables)
  --strict-export        fail the run when a score export fails (default: warn and keep the verdicts)
  --concurrency <n>      cases in parallel (default 4)
  --model <a,b,...>      run every case once per model (CaseInput.model) and print a side-by-side table
                         (repeatable; default: the config's \`models\`)
  --repeat <n>           re-run each failed case n times: flaky (some re-run passed) or regressed (none did);
                         flaky failures do not fail the run
  --accept               fill ~ placeholders in expect from this run's recordings
  --watch                re-run when cases, fixtures or code change
  --bail                 stop starting cases after the first failure
  --results              write the results directory the viewer reads (default: on, off under CI)
  --no-results           do not write it
  --tenant <id>          record the run under this tenant
  --config <path>        viewport.config.{ts,mts,js,mjs}
`;

const OPTIONS = {
  mode: { type: "string" },
  rerecord: { type: "boolean" },
  tag: { type: "string", multiple: true },
  "exclude-tag": { type: "string", multiple: true },
  grep: { type: "string" },
  reporter: { type: "string", multiple: true },
  concurrency: { type: "string" },
  model: { type: "string", multiple: true },
  repeat: { type: "string" },
  accept: { type: "boolean" },
  watch: { type: "boolean" },
  bail: { type: "boolean" },
  "strict-export": { type: "boolean" },
  results: { type: "boolean" },
  "no-results": { type: "boolean" },
  tenant: { type: "string" },
  config: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

type Values = ReturnType<typeof parse<typeof OPTIONS>>["values"];

/** Filter loaded cases by tags and a pattern. */
export function selectCases(
  cases: readonly LoadedCase[],
  o: { tags?: string[]; excludeTags?: string[]; grep?: string },
): LoadedCase[] {
  let re: RegExp | undefined;
  if (o.grep !== undefined) {
    try {
      re = new RegExp(o.grep);
    } catch (err) {
      throw new UsageError(`--grep: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return cases.filter(({ case: c }) => {
    const tags = c.tags ?? [];
    if (o.tags?.length && !o.tags.some((t) => tags.includes(t))) return false;
    if (o.excludeTags?.some((t) => tags.includes(t))) return false;
    if (re && !re.test(c.id) && !(c.description !== undefined && re.test(c.description))) return false;
    return true;
  });
}

function modeOf(values: Values, config: ResolvedConfig, io: CliIo): Mode {
  let flag: Mode | undefined;
  if (values.rerecord) {
    if (values.mode !== undefined && values.mode !== "record")
      throw new UsageError("--rerecord means --mode record; drop one");
    flag = "record";
  } else if (values.mode !== undefined) {
    if (!(MODES as readonly string[]).includes(values.mode))
      throw new UsageError(`--mode must be one of ${MODES.join(", ")}, got "${values.mode}"`);
    flag = values.mode as Mode;
  }
  const env =
    io.env.VIEWPORT_EVALS_MODE === undefined || io.env.VIEWPORT_EVALS_MODE === "" ? undefined : defaultMode(io.env);
  const { mode, warning } = resolveMode({
    flag,
    env,
    config: config.modeSource === "file" ? config.mode : undefined,
    ciOverride: config.ciOverride,
    ci: isCi(io.env),
  });
  if (warning !== undefined) io.stderr.write(`${warning}\n`);
  return mode;
}

/** The reporters for a run: the requested ones (default pretty), plus github under GitHub Actions. */
export function reportersFor(specs: readonly string[] | undefined, io: CliIo, strictExport = false): Reporter[] {
  const options = { out: io.stdout, env: io.env, ...(strictExport ? { strict: true } : {}) };
  const list = specs?.length
    ? specs.map((s) => reporterFor(resolveSpec(s, io.cwd), options))
    : [prettyReporter(options)];
  if (io.env.GITHUB_ACTIONS === "true" && !list.some((r) => r.name === "github"))
    list.push(reporterFor("github", options));
  return list;
}

/** The results reporter for this run, unless `--no-results` or CI (without `--results`) turns it off. */
function resultsFor(values: Values, config: ResolvedConfig, io: CliIo): ResultsReporter | undefined {
  if (values.results && values["no-results"]) throw new UsageError("--results and --no-results contradict; drop one");
  const flag = values.results ? true : values["no-results"] ? false : undefined;
  if (!resultsEnabled(flag, io.env)) return undefined;
  return resultsReporter({
    dir: config.resultsDir,
    cwd: io.cwd,
    ...(config.path !== undefined ? { configPath: config.path } : {}),
    ...(values.tenant !== undefined ? { tenant: values.tenant } : {}),
    warn: (message) => io.stderr.write(`${message}\n`),
  });
}

const resolveSpec = (spec: string, cwd: string): string => {
  const eq = spec.indexOf("=");
  return eq < 0 ? spec : `${spec.slice(0, eq)}=${resolve(cwd, spec.slice(eq + 1))}`;
};

/** Cases after `--bail` trips are skipped, not run. Wraps each case so the check happens when it starts. */
function bailable(cases: readonly LoadedCase[], tripped: () => boolean): LoadedCase[] {
  return cases.map((lc) => ({
    file: lc.file,
    index: lc.index,
    get case() {
      return tripped() ? { ...lc.case, skip: "--bail: an earlier case failed" } : lc.case;
    },
  }));
}

async function runOnce(
  values: Values,
  positionals: string[],
  io: CliIo,
  fresh: boolean,
): Promise<{ code: number; report?: Report }> {
  const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env, fresh });
  const loaded = positionals.length
    ? await loadCases(positionals, { cwd: io.cwd })
    : await loadCases(config.cases, { cwd: config.rootDir });
  const cases = selectCases(loaded, { tags: values.tag, excludeTags: values["exclude-tag"], grep: values.grep });
  if (!cases.length) {
    io.stderr.write(
      loaded.length ? `no cases matched the filters (${loaded.length} loaded)\n` : "no case files found\n",
    );
    return { code: EXIT.usage };
  }
  const mode = modeOf(values, config, io);
  const ci = isCi(io.env);
  const reporters = reportersFor(values.reporter, io, values["strict-export"] === true);
  const results = resultsFor(values, config, io);
  if (results) reporters.push(results);
  const reporter = combineReporters(reporters);
  let failed = false;
  let pending: Promise<void> = Promise.resolve();
  let report: Report;
  try {
    await reporter.onRunStart({ mode, cases: cases.length, ci });
    report = await runCases(values.bail ? bailable(cases, () => failed) : cases, {
      mode,
      config,
      ci,
      concurrency: positiveInt("concurrency", values.concurrency) ?? config.concurrency,
      ...(values.model?.length ? { models: modelList(values.model) } : {}),
      ...(values.repeat !== undefined ? { repeat: positiveInt("repeat", values.repeat) ?? 0 } : {}),
      onCaseStart: reporter.onCaseStart,
      observer: { attemptStart: reporter.onAttemptStart, event: reporter.onEvent, worlds: reporter.onWorlds },
      onCaseDone: (v) => {
        if (v.status === "fail" || v.status === "error") failed = true;
        pending = pending.then(() => reporter.onCaseDone(v));
      },
    });
    await pending;
    await reporter.onRunEnd(report);
  } finally {
    results?.writer.interrupt(); // no-op after a normal end
  }
  if (results?.writer.ok && io.stderr.isTTY)
    io.stderr.write(`results: ${showPath(results.writer.runDir, io.cwd)} (open with viewport-evals ui)\n`);
  if (values.accept) {
    for (const r of await acceptPlaceholders(cases, report.verdicts, {
      headroom: config.acceptHeadroom,
      prices: config.prices,
    })) {
      io.stderr.write(`${showPath(r.file, io.cwd)}: accepted ${r.filled.join(", ")}\n`);
    }
  }
  return { code: report.ok ? EXIT.ok : EXIT.failed, report };
}

const IGNORED = ["node_modules", ".git", "dist", ".viewport", "coverage", "__fixtures__"].map(
  (d) => `${sep}${d}${sep}`,
);
/** Cases and code. Never JSON: fixtures and reports are written during a run and must not re-trigger it. */
const WATCHED = /\.(ya?ml|[cm]?[jt]sx?|py)$/;

export async function runCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, OPTIONS);
  if (values.help) {
    io.stdout.write(RUN_HELP);
    return EXIT.ok;
  }
  if (!values.watch) return (await runOnce(values, positionals, io, false)).code;

  // Watch: run, then re-run (serialized, debounced) on changes until the signal aborts.
  const runSafely = async (): Promise<number> => {
    try {
      return (await runOnce(values, positionals, io, true)).code;
    } catch (err) {
      io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT.usage;
    }
  };
  let code = await runSafely();
  io.stderr.write("\nwatching for changes (ctrl+c to exit)\n");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  const trigger = () => {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        code = await runSafely();
        io.stderr.write("\nwatching for changes (ctrl+c to exit)\n");
      } while (again);
      running = undefined;
    })();
  };
  let watcher: FSWatcher | undefined;
  await new Promise<void>((done) => {
    if (io.signal?.aborted) return done();
    watcher = watch(io.cwd, { recursive: true }, (_event, name) => {
      if (name === null) return;
      const path = `${sep}${name.toString()}`;
      if (IGNORED.some((d) => path.includes(d)) || !WATCHED.test(path)) return;
      clearTimeout(timer);
      timer = setTimeout(trigger, 100);
    });
    io.signal?.addEventListener("abort", () => done(), { once: true });
  });
  watcher?.close();
  clearTimeout(timer);
  await running;
  return code;
}
