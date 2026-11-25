import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fromOtelTrace } from "./adapters/otel.js";
import { loadConfig } from "./config.js";
import { readFixture, writeFixture } from "./fixtures.js";
import { caseJsonSchema } from "./json-schema.js";
import { filterCases, loadCases } from "./loader.js";
import { CLI_NAME, PRODUCT_NAME, VERSION } from "./meta.js";
import { prettyCaseLine, prettySummary, render, REPORTERS, renderMarkdown, type ReporterName } from "./reporters/index.js";
import { runCases, type Mode } from "./runner.js";
import { parseTrajectory } from "./trajectory.js";

export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

const HELP = `${PRODUCT_NAME} ${VERSION}

Usage:
  ${CLI_NAME} run <globs...> [options]      Run cases (replay fixtures by default)
  ${CLI_NAME} validate <globs...>           Check case files against the schema
  ${CLI_NAME} schema [--out file]           Print the JSON Schema for case files
  ${CLI_NAME} import <trace.json> --case <id> --out <fixture.json> [--format otlp|trajectory] [--append]
                                            Turn a recorded trace into a replay fixture

Run options:
  --mode <replay|live|record>   replay: assert recorded fixtures, no model calls (default)
                                live:   call the agent, apply runs and pass_threshold
                                record: call the agent and write fixtures
  --tag <tag>                   Only cases with this tag (repeatable, OR-ed)
  --exclude-tag <tag>           Skip cases with this tag (repeatable)
  --grep <regex>                Only cases whose id or description matches
  --reporter <name[=path]>      pretty | json | junit | markdown (repeatable). Default: pretty
  --config <file>               Config module. Default: ./${CLI_NAME}.config.mjs if present
  --concurrency <n>             Cases in parallel. Default: config.concurrency or 4
  --no-color                    Disable ANSI colors

Exit codes: 0 all passed, 1 a case failed or errored, 2 bad usage, config or case files.
When GITHUB_STEP_SUMMARY is set, a markdown summary is appended to it.
`;

interface Io {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
}

const defaultIo = (): Io => ({
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  cwd: process.cwd(),
  env: process.env,
  isTTY: Boolean(process.stdout.isTTY),
});

class UsageError extends Error {}

function parseReporters(values: string[] | undefined): Array<{ name: ReporterName; path?: string }> {
  const specs = values?.length ? values : ["pretty"];
  return specs.map((spec) => {
    const [name, path] = spec.split("=", 2) as [string, string | undefined];
    if (!REPORTERS.includes(name as ReporterName)) {
      throw new UsageError(`unknown reporter "${name}"; use one of ${REPORTERS.join(", ")}`);
    }
    return { name: name as ReporterName, ...(path ? { path } : {}) };
  });
}

async function writeOut(path: string, content: string, cwd: string) {
  const abs = resolve(cwd, path);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

async function cmdRun(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      mode: { type: "string", default: "replay" },
      tag: { type: "string", multiple: true },
      "exclude-tag": { type: "string", multiple: true },
      grep: { type: "string" },
      reporter: { type: "string", multiple: true },
      config: { type: "string" },
      concurrency: { type: "string" },
      "no-color": { type: "boolean", default: false },
    },
  });
  if (positionals.length === 0) throw new UsageError("run needs at least one glob, e.g. 'cases/**/*.yaml'");
  const mode = values.mode as Mode;
  if (!["replay", "live", "record"].includes(mode)) throw new UsageError(`--mode must be replay, live or record`);
  const reporters = parseReporters(values.reporter);
  const concurrency = values.concurrency ? Number(values.concurrency) : undefined;
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    throw new UsageError("--concurrency must be a positive integer");
  }

  const config = await loadConfig(values.config, io.cwd);
  const all = await loadCases(positionals, { cwd: io.cwd, fixturesDir: config.fixturesDir });
  const cases = filterCases(all, {
    tags: values.tag,
    excludeTags: values["exclude-tag"],
    grep: values.grep,
  });
  if (cases.length === 0) {
    io.stderr(`no cases selected (${all.length} loaded, filters removed all)\n`);
    return EXIT.usage;
  }

  const color = io.isTTY && !values["no-color"] && !io.env["NO_COLOR"];
  const reportOpts = { cwd: io.cwd, prices: config.pricing, color };
  // Stream pretty output to stdout when it is the stdout reporter, so long runs show progress.
  const streamPretty = reporters.some((r) => r.name === "pretty" && !r.path);

  const summary = await runCases(cases, {
    mode,
    config,
    ...(concurrency ? { concurrency } : {}),
    onCaseDone: streamPretty ? (r) => io.stdout(prettyCaseLine(r, reportOpts) + "\n") : undefined,
  });

  for (const r of reporters) {
    if (r.name === "pretty" && !r.path) {
      io.stdout(prettySummary(summary, reportOpts) + "\n");
      continue;
    }
    const content = render(r.name, summary, { ...reportOpts, color: r.path ? false : color });
    if (r.path) await writeOut(r.path, content, io.cwd);
    else io.stdout(content);
  }

  const stepSummary = io.env["GITHUB_STEP_SUMMARY"];
  if (stepSummary) await appendFile(stepSummary, renderMarkdown(summary, reportOpts) + "\n");

  return summary.ok ? EXIT.ok : EXIT.failed;
}

async function cmdValidate(args: string[], io: Io): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  if (positionals.length === 0) throw new UsageError("validate needs at least one glob");
  const cases = await loadCases(positionals, { cwd: io.cwd });
  io.stdout(`${cases.length} cases valid\n`);
  return EXIT.ok;
}

async function cmdSchema(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({ args, options: { out: { type: "string" } } });
  const text = JSON.stringify(caseJsonSchema(), null, 2) + "\n";
  if (values.out) await writeOut(values.out, text, io.cwd);
  else io.stdout(text);
  return EXIT.ok;
}

async function cmdImport(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      case: { type: "string" },
      out: { type: "string" },
      format: { type: "string", default: "otlp" },
      append: { type: "boolean", default: false },
    },
  });
  const [input] = positionals;
  if (!input || !values.case || !values.out) throw new UsageError("import needs <trace.json> --case <id> --out <fixture.json>");
  const raw = JSON.parse(await readFile(resolve(io.cwd, input), "utf8"));
  const traj =
    values.format === "otlp" ? fromOtelTrace(raw) : values.format === "trajectory" ? parseTrajectory(raw) : undefined;
  if (!traj) throw new UsageError("--format must be otlp or trajectory");
  const out = resolve(io.cwd, values.out);
  const existing = values.append ? await readFixture(out) : undefined;
  const runs = [...(existing?.runs ?? []), traj];
  await writeFixture(out, values.case, runs, existing?.agent);
  io.stdout(`wrote ${out} (${runs.length} run${runs.length === 1 ? "" : "s"}, ${traj.events.length} events)\n`);
  return EXIT.ok;
}

export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "run":
        return await cmdRun(rest, io);
      case "validate":
        return await cmdValidate(rest, io);
      case "schema":
        return await cmdSchema(rest, io);
      case "import":
        return await cmdImport(rest, io);
      case "--version":
      case "-v":
        io.stdout(`${VERSION}\n`);
        return EXIT.ok;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.stdout(HELP);
        return cmd === undefined ? EXIT.usage : EXIT.ok;
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`${CLI_NAME}: ${msg}\n`);
    if (err instanceof UsageError) io.stderr(`run \`${CLI_NAME} --help\` for usage\n`);
    return EXIT.usage;
  }
}
