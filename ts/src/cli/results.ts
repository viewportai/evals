/** `viewport-evals results reindex [dir]`: rebuild every index of a results directory from its run dirs. */
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import { showPath } from "../paths.js";
import { reindex } from "../report/results/indexes.js";
import { parse } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";

export const RESULTS_HELP = `Usage: viewport-evals results reindex [dir] [--config <path>]

Rebuild the run, case and attempt indexes of a results directory from its run dirs (default: the config's
resultsDir, .viewport/evals/runs). Safe while other runs write: the runs index is rewritten under its lock.
`;

/** The results directory a command works on: the positional, else the config's. */
export async function resultsDirOf(dir: string | undefined, config: string | undefined, io: CliIo): Promise<string> {
  if (dir !== undefined) return resolve(io.cwd, dir);
  return (await loadConfig(config, { cwd: io.cwd, env: io.env })).resultsDir;
}

export async function resultsCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.stdout.write(RESULTS_HELP);
    return EXIT.ok;
  }
  const [action, dir, ...extra] = positionals;
  if (action !== "reindex") {
    throw new UsageError(
      action === undefined
        ? "missing action; try: results reindex"
        : `unknown action "${action}"; try: results reindex`,
    );
  }
  if (extra.length) throw new UsageError(`unexpected argument "${extra[0]}"`);
  const target = await resultsDirOf(dir, values.config, io);
  const r = reindex(target);
  const shown = showPath(target, io.cwd);
  io.stdout.write(
    `reindexed ${shown}: ${r.runs} run${r.runs === 1 ? "" : "s"}, ${r.cases} case${r.cases === 1 ? "" : "s"}\n`,
  );
  return EXIT.ok;
}
