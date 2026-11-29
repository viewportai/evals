/**
 * `viewport-evals import <source> --case <id>`: turn production traces into regression tests.
 *
 * Sources: `langfuse:<trace id>`, `langsmith:<trace id>`, `braintrust:<root span id>` (keys from each platform's
 * environment variables), or a file or directory: a trajectory or a list of them, trajectory JSONL segments, core
 * trajectory store records, OTLP JSON, or a Langfuse, LangSmith or Braintrust export. Every trace is redacted.
 *
 * For a case that exists, the fixture is written (or appended to with `--append`). For a new id, a case file is
 * written too: the trace's prompt, `replay: { tools: recorded }` so tool calls are served from the trace, and `~`
 * placeholders that `run --accept` fills. Each run is `source: imported`: model calls record on the first run, tool
 * results stay pinned. `--sample N` picks N traces (by `sha256(trace id)`) and writes one case each, `<id>-<k>`.
 */
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Trajectory } from "@viewportai/core";
import { loadCases } from "../case/files.js";
import type { Case } from "../case/types.js";
import { loadConfig } from "../config.js";
import {
  assertContained,
  FIXTURE_SCHEMA_URL,
  type Fixture,
  type FixtureRun,
  fileFixtureStore,
  fileFixtureStoreAt,
  fixturePathFor,
  newFixture,
} from "../fixture.js";
import { type ImportedTrace, importTraces, parseSource, parseTraces, promptOf, sampleTraces } from "../import/index.js";
import { importOtlp } from "../otel/index.js";
import { renameWithRetry, showPath } from "../paths.js";
import { parse, positiveInt } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";
import { commentText, doubleQuoted } from "./yaml-write.js";

export const IMPORT_HELP = `Usage: viewport-evals import <source> --case <id> [options]

Turn production traces into regression tests: a fixture whose runs are the traces (source: imported), plus a case
file with ~ placeholders when --case names a new case.

Sources:
  langfuse:<trace id>       LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL
  langsmith:<trace id>      LANGSMITH_API_KEY, LANGSMITH_ENDPOINT, LANGSMITH_PROJECT_ID (optional)
  braintrust:<root span id> BRAINTRUST_API_KEY, BRAINTRUST_PROJECT_ID, BRAINTRUST_API_URL
  <file | directory>        trajectory JSON or JSONL segments, trajectory store records, OTLP JSON,
                            or a Langfuse, LangSmith or Braintrust export

Options:
  --case <id>        the case to write (required)
  --sample <n>       pick n traces and write one case each (<id>-1, <id>-2, ...)
  --tag <tag>        add a tag to new cases (repeatable), e.g. --tag golden
  --redact <keys>    extra comma-separated keys whose values are redacted
  --dir <dir>        where new cases go (default: the first cases glob's directory)
  --append           add runs to an existing fixture instead of replacing it
  --out <file>       write the fixture here (one case only; no case file)
  --config <path>    config file
`;

// ---------------------------------------------------------------- compatibility

/** Map OTLP JSON GenAI spans to trajectories (the otel adapter's `importOtlp`). */
export const trajectoriesFromOtlp = (doc: Record<string, unknown>): Trajectory[] => importOtlp(doc);

/** Parse an import file into one trajectory per trace. */
export const parseTrace = (text: string, name: string): Trajectory[] =>
  parseTraces(text, name).map((t) => t.trajectory);

// ---------------------------------------------------------------- the case file

/** Every value is double-quoted, its line breaks and control characters escaped: data never becomes YAML syntax. */
const q = doubleQuoted;

/** The directory of the first cases glob before any wildcard: `evals/**\/*.yaml` -> `evals`. */
export function casesDirOf(globs: readonly string[]): string {
  const first = globs[0] ?? "evals/**/*.yaml";
  const parts = first.split("/");
  const fixed: string[] = [];
  for (const p of parts) {
    if (/[*?[{]/.test(p) || p.endsWith(".yaml") || p.endsWith(".yml")) break;
    fixed.push(p);
  }
  return fixed.join("/") || ".";
}

/**
 * A new case for an imported trace: YAML text with `~` placeholders for `run --accept`. The same text in both
 * languages. Untrusted values (the source, the trace id, the prompt) are double-quoted scalars, and in comments are
 * escaped by `commentText`, so a line break in a trace id cannot add keys to the case.
 */
export function importedCaseYaml(id: string, trace: ImportedTrace, source: string, tags: readonly string[]): string {
  const prompt = promptOf(trace.trajectory.input);
  const input = importedInput(trace);
  const lines = [
    `# Imported from ${commentText(source)}${trace.id && !source.endsWith(trace.id) ? ` (trace ${commentText(trace.id)})` : ""} by viewport-evals import.`,
    "# Review it, run `viewport-evals run --accept` to fill the ~ placeholders, then commit the case and fixture.",
    `id: ${q(id)}`,
    `description: ${q(`Imported ${trace.format} trace${trace.id ? ` ${trace.id}` : ""}.`)}`,
    `tags: [${["imported", ...tags.filter((t) => t !== "imported")].map(q).join(", ")}]`,
  ];
  if (prompt === undefined) {
    lines.push("# The trace input holds no plain prompt: this is its JSON. Edit it to what the agent receives.");
  }
  lines.push(`input: ${q(input)}`);
  lines.push(
    "replay:",
    "  tools: recorded",
    "expect:",
    "  tools:",
    "    exactly: ~",
    "  model_calls: ~",
    "  budget:",
    "    tokens: ~",
    "    cost_usd: ~",
    "  baseline:",
    "    tools: same",
    "    cost_usd:",
    `      max_increase: "20%"`,
    "",
  );
  return lines.join("\n");
}

/** The `input` an imported case is written with: the prompt, else the input's JSON. */
export function importedInput(trace: ImportedTrace): string {
  const input = trace.trajectory.input;
  return promptOf(input) ?? (input === undefined ? "" : JSON.stringify(input));
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text);
  await renameWithRetry(tmp, path);
}

const runOf = (t: ImportedTrace): FixtureRun => ({ source: "imported", trajectory: t.trajectory });

// ---------------------------------------------------------------- the command

export async function importCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    case: { type: "string" },
    sample: { type: "string" },
    tag: { type: "string", multiple: true },
    redact: { type: "string" },
    dir: { type: "string" },
    append: { type: "boolean" },
    out: { type: "string" },
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.stdout.write(IMPORT_HELP);
    return EXIT.ok;
  }
  if (positionals.length !== 1)
    throw new UsageError("import takes exactly one source (a file, a directory, or langfuse:<id>)");
  if (!values.case) throw new UsageError("import needs --case <id>");
  const sample = positiveInt("sample", values.sample);
  if (sample !== undefined && values.out)
    throw new UsageError("--out writes one fixture; it cannot be used with --sample");
  const source = positionals[0] as string;
  const redact = (values.redact ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let traces = await importTraces(source, { cwd: io.cwd, env: io.env, redact });
  if (sample !== undefined) traces = sampleTraces(traces, sample);

  const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env });
  const now = (io.now ?? (() => new Date()))().toISOString();
  const show = (p: string) => showPath(p, io.cwd);
  const label = parseSource(source) ? source : showPath(resolve(io.cwd, source), io.cwd);

  if (values.out) {
    const path = resolve(io.cwd, values.out);
    const existing = values.append ? await fileFixtureStore.read(path) : undefined;
    const runs = traces.map(runOf);
    const fixture: Fixture = existing
      ? { ...existing, runs: [...existing.runs, ...runs] }
      : { $schema: FIXTURE_SCHEMA_URL, id: values.case, recorded_at: now, runs };
    await fileFixtureStoreAt(io.cwd).write(path, fixture);
    io.stdout.write(`${existing ? "appended" : "wrote"} ${plural(runs.length, "run")} to ${show(path)}\n`);
    return EXIT.ok;
  }

  const known = await loadCases(config.cases, { cwd: config.rootDir });
  const groups: Array<{ id: string; traces: ImportedTrace[] }> =
    sample === undefined
      ? [{ id: values.case, traces }]
      : traces.map((t, i) => ({ id: `${values.case}-${i + 1}`, traces: [t] }));
  const casesDir = resolve(config.rootDir, values.dir ?? casesDirOf(config.cases));

  for (const group of groups) {
    const found = known.find((lc) => lc.case.id === group.id);
    const runs = group.traces.map(runOf);
    let caseFile: string;
    let c: Case;
    let wroteCase = false;
    if (found) {
      caseFile = found.file;
      c = found.case;
    } else {
      caseFile = join(casesDir, `${group.id}.yaml`);
      if (await exists(caseFile)) throw new UsageError(`${show(caseFile)} exists but holds no case "${group.id}"`);
      const first = group.traces[0] as ImportedTrace;
      c = { id: group.id, input: importedInput(first) };
      // Both paths are checked before anything is written, so a refused fixture leaves no orphan case file.
      await assertContained(caseFile, config.rootDir);
      await assertContained(fixturePathFor(c, caseFile, config.fixturesDir), config.rootDir);
      await writeAtomic(caseFile, importedCaseYaml(group.id, first, label, values.tag ?? []));
      wroteCase = true;
    }
    const path = fixturePathFor(c, caseFile, config.fixturesDir);
    const existing = values.append ? await fileFixtureStore.read(path) : undefined;
    const fixture: Fixture = existing ? { ...existing, runs: [...existing.runs, ...runs] } : newFixture(c, runs, now);
    await fileFixtureStoreAt(config.rootDir).write(path, fixture);
    if (wroteCase) io.stdout.write(`wrote case ${group.id} to ${show(caseFile)}\n`);
    io.stdout.write(`${existing ? "appended" : "wrote"} ${plural(runs.length, "run")} to ${show(path)}\n`);
  }
  if (groups.some((g) => !known.some((lc) => lc.case.id === g.id)))
    io.stdout.write("next: viewport-evals run --accept, then review and commit the diff\n");
  return EXIT.ok;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
