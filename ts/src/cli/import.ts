/**
 * `viewport-evals import <file> --case <id> [--append]`: turn a trace into a fixture that `--mode rescore` evaluates.
 *
 * Accepted inputs, detected from content:
 * - a trajectory (`{ events: [...] }`) or a JSON array of them (one run each);
 * - a trajectory JSONL stream (`*.trajectory.jsonl`: a header line without `events`, then one event per line);
 * - OTLP JSON (`{ resourceSpans: [...] }`) with OpenTelemetry GenAI spans (`gen_ai.operation.name` `chat`,
 *   `execute_tool`, `invoke_agent`); one run per trace id.
 */
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { Event, Trajectory } from "@viewportai/core";
import { loadCases } from "../case/files.js";
import { loadConfig } from "../config.js";
import { FIXTURE_SCHEMA_URL, type Fixture, fileFixtureStore, fixturePathFor, newFixture } from "../fixture.js";
import { importOtlp } from "../otel/index.js";
import { isPlainObject } from "../util.js";
import { parse } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";

export const IMPORT_HELP = `Usage: viewport-evals import <file> --case <id> [--append] [--out <fixture.json>] [--config <path>]

Import a trajectory (JSON or JSONL) or OTLP JSON GenAI spans into a case's fixture, for --mode rescore.
`;

// ---------------------------------------------------------------- OTLP JSON

/** Map OTLP JSON GenAI spans to trajectories (the otel adapter's `importOtlp`). */
export const trajectoriesFromOtlp = (doc: Record<string, unknown>): Trajectory[] => importOtlp(doc);

// ---------------------------------------------------------------- detection

const isTrajectory = (v: unknown): v is Trajectory => isPlainObject(v) && Array.isArray(v.events);

/** Parse an import file into one trajectory per run. */
export function parseTrace(text: string, name: string): Trajectory[] {
  const trimmed = text.trim();
  if (trimmed === "") throw new UsageError(`${name}: empty file`);
  let whole: unknown;
  try {
    whole = JSON.parse(trimmed);
  } catch {
    whole = undefined;
  }
  if (whole !== undefined) {
    if (isTrajectory(whole)) return [whole];
    if (Array.isArray(whole) && whole.length && whole.every(isTrajectory)) return whole;
    if (isPlainObject(whole) && Array.isArray(whole.resourceSpans)) {
      const runs = trajectoriesFromOtlp(whole);
      if (!runs.length)
        throw new UsageError(`${name}: no GenAI spans (gen_ai.operation.name chat, execute_tool, invoke_agent) found`);
      return runs;
    }
    throw new UsageError(`${name}: not a trajectory, a list of trajectories, or OTLP JSON`);
  }
  // JSONL: a header line without events, then one event per line.
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== "");
  const parsed = lines.map((l, i) => {
    try {
      return JSON.parse(l) as unknown;
    } catch {
      throw new UsageError(`${name}:${i + 1}: invalid JSON`);
    }
  });
  const [head, ...rest] = parsed;
  if (!isPlainObject(head) || "events" in head || !rest.every((e) => isPlainObject(e) && typeof e.type === "string")) {
    throw new UsageError(`${name}: JSONL must be a header line without "events", then one event per line`);
  }
  return [{ ...head, events: rest as Event[] }];
}

export async function importCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    case: { type: "string" },
    append: { type: "boolean" },
    out: { type: "string" },
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.stdout.write(IMPORT_HELP);
    return EXIT.ok;
  }
  if (positionals.length !== 1) throw new UsageError("import takes exactly one trace file");
  if (!values.case) throw new UsageError("import needs --case <id>");
  const input = positionals[0] as string;
  const runs = parseTrace(await readFile(resolve(io.cwd, input), "utf8"), input).map((trajectory) => ({ trajectory }));

  const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env });
  const found = (await loadCases(config.cases, { cwd: config.rootDir })).find((lc) => lc.case.id === values.case);
  let path: string;
  if (values.out) path = resolve(io.cwd, values.out);
  else if (found) path = fixturePathFor(found.case, found.file, config.fixturesDir);
  else throw new UsageError(`no case "${values.case}" in ${config.cases.join(", ")}; pass --out <fixture.json>`);

  const now = (io.now ?? (() => new Date()))().toISOString();
  const existing = values.append ? await fileFixtureStore.read(path) : undefined;
  let fixture: Fixture;
  if (existing) fixture = { ...existing, runs: [...existing.runs, ...runs] };
  else if (found) fixture = newFixture(found.case, runs, now);
  else fixture = { $schema: FIXTURE_SCHEMA_URL, id: values.case, recorded_at: now, runs };
  await fileFixtureStore.write(path, fixture);
  io.stdout.write(
    `${existing ? "appended" : "wrote"} ${runs.length} run${runs.length === 1 ? "" : "s"} to ${relative(io.cwd, path) || path}\n`,
  );
  return EXIT.ok;
}
