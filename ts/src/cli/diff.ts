/**
 * `viewport-evals diff <baseline> <candidate>`: what changed between two runs, as a TrajectoryDiff
 * (`evals/trajectory_diff/v1`). Each side is a fixture (`--run n`), a report (`--case id`, `--run n`), a trajectory
 * JSON or JSONL file, or an import source. `--against imported <candidate>` takes the baseline from the imported
 * trace: the candidate fixture's own, or the `--case` fixture's.
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stableJson, type Trajectory } from "@viewportai/core";
import { loadCases } from "../case/files.js";
import { loadConfig } from "../config.js";
import { formatDiff, importedLabel, trajectoryDiff, unchanged } from "../diff/index.js";
import { type Fixture, fileFixtureStore, fixturePathFor, importedOf } from "../fixture.js";
import { importTraces } from "../import/index.js";
import type { Report } from "../run/runner.js";
import { isPlainObject } from "../util.js";
import { parse, positiveInt } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";

export const DIFF_HELP = `Usage: viewport-evals diff <baseline> <candidate> [options]
       viewport-evals diff --against imported <candidate> [options]

Compare two runs: tool steps aligned by LCS with argument diffs, the output, and model call, token, cost and
latency deltas. Each side is a fixture, a report (--case), a trajectory JSON or JSONL file, or an import source.

Options:
  --against imported  baseline = the imported trace (the candidate fixture's, or the --case fixture's)
  --case <id>         the case to read from a report, or whose fixture holds the imported baseline
  --run <n>           which run (1-based, default 1)
  --json              print the diff as JSON (evals/trajectory_diff/v1)
  --out <file>        also write the JSON here
  --fail-on-change    exit 1 when anything changed
  --config <path>     config file
`;

interface Side {
  trajectory: Trajectory;
  /** The imported trajectory behind it, when the side is a fixture run of an imported case. */
  imported?: Trajectory;
  label: string;
}

const isFixture = (v: unknown): v is Fixture => isPlainObject(v) && typeof v.id === "string" && Array.isArray(v.runs);
const isReport = (v: unknown): v is Report => isPlainObject(v) && Array.isArray(v.verdicts);

/** Read one side of a diff. */
async function readSide(source: string, io: CliIo, opts: { caseId?: string; run: number }): Promise<Side> {
  const path = resolve(io.cwd, source);
  let doc: unknown;
  try {
    doc = JSON.parse(await readFile(path, "utf8"));
  } catch {
    doc = undefined;
  }
  const i = opts.run - 1;
  if (isFixture(doc)) {
    const r = doc.runs[i];
    if (!r) throw new UsageError(`${source}: no run ${opts.run} (${doc.runs.length} recorded)`);
    const imported = importedOf(r);
    return { trajectory: r.trajectory, ...(imported ? { imported } : {}), label: `fixture ${doc.id}` };
  }
  if (isReport(doc)) {
    const verdicts = opts.caseId ? doc.verdicts.filter((v) => v.id === opts.caseId) : doc.verdicts;
    if (verdicts.length !== 1)
      throw new UsageError(
        opts.caseId
          ? `${source}: no case "${opts.caseId}"`
          : `${source} holds ${doc.verdicts.length} cases; pass --case <id>`,
      );
    const t = verdicts[0]?.runs[i]?.trajectory;
    if (!t) throw new UsageError(`${source}: case ${verdicts[0]?.id} has no trajectory for run ${opts.run}`);
    return { trajectory: t, label: `report ${verdicts[0]?.id}` };
  }
  const traces = await importTraces(source, { cwd: io.cwd, env: io.env });
  const t = traces[i];
  if (!t) throw new UsageError(`${source}: no trace ${opts.run} (${traces.length} found)`);
  return { trajectory: t.trajectory, label: source };
}

export async function diffCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    against: { type: "string" },
    case: { type: "string" },
    run: { type: "string" },
    json: { type: "boolean" },
    out: { type: "string" },
    "fail-on-change": { type: "boolean" },
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.stdout.write(DIFF_HELP);
    return EXIT.ok;
  }
  const run = positiveInt("run", values.run) ?? 1;
  const caseId = values.case;
  let baseline: Trajectory;
  let candidate: Side;
  let source: string;
  if (values.against !== undefined) {
    if (values.against !== "imported") throw new UsageError(`--against takes "imported", got "${values.against}"`);
    if (positionals.length !== 1) throw new UsageError("diff --against imported takes one candidate");
    candidate = await readSide(positionals[0] as string, io, { ...(caseId ? { caseId } : {}), run });
    let imported = candidate.imported;
    if (!imported) {
      if (!caseId) throw new UsageError("the candidate holds no imported trace; pass --case <id> to use its fixture");
      const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env });
      const lc = (await loadCases(config.cases, { cwd: config.rootDir })).find((x) => x.case.id === caseId);
      if (!lc) throw new UsageError(`no case "${caseId}" in ${config.cases.join(", ")}`);
      const fixture = await fileFixtureStore.read(fixturePathFor(lc.case, lc.file, config.fixturesDir));
      imported = importedOf(fixture?.runs[run - 1] ?? fixture?.runs[0]);
      if (!imported) throw new UsageError(`case "${caseId}" has no imported trace in its fixture`);
    }
    baseline = imported;
    source = importedLabel(imported) ?? "imported";
  } else {
    if (positionals.length !== 2) throw new UsageError("diff takes a baseline and a candidate");
    const b = await readSide(positionals[0] as string, io, { ...(caseId ? { caseId } : {}), run });
    candidate = await readSide(positionals[1] as string, io, { ...(caseId ? { caseId } : {}), run });
    baseline = b.trajectory;
    source = positionals[0] as string;
  }
  const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env }).catch(() => undefined);
  const d = trajectoryDiff(baseline, candidate.trajectory, {
    ...(config ? { prices: config.prices } : {}),
    source,
  });
  const json = `${stableJson(d, { indent: 2 })}\n`;
  if (values.out) await writeFile(resolve(io.cwd, values.out), json);
  io.stdout.write(values.json ? json : formatDiff(d));
  return values["fail-on-change"] && !unchanged(d) ? EXIT.failed : EXIT.ok;
}
