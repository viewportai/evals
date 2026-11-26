/**
 * The `viewport-evals` CLI. `main(argv, io)` runs in process and returns the exit code, so every command is testable
 * without spawning. Exit codes: 0 all passed (or skipped/xfailed), 1 any fail, error or xpass, 2 usage or spec errors.
 */
import { formatIssue, SpecError, ViewportError } from "@viewportai/core";
import { VERSION } from "../generated/spec.js";
import { conformanceCommand } from "./conformance.js";
import { diffCommand } from "./diff.js";
import { importCommand } from "./import.js";
import { initCommand } from "./init.js";
import { type CliIo, defaultIo, EXIT, UsageError } from "./io.js";
import { migrateCommand } from "./migrate.js";
import { resultsCommand } from "./results.js";
import { runCommand } from "./run.js";
import { schemaCommand } from "./schema.js";
import { showCommand } from "./show.js";
import { uiCommand } from "./ui.js";
import { validateCommand } from "./validate.js";

export const HELP = `viewport-evals ${VERSION}: trajectory tests for AI agents

Usage: viewport-evals <command> [options]

Commands:
  run [globs...]       run cases (records what is missing locally, replays everything in CI)
  validate [globs...]  check case files without running them
  show <fixture>       print a recorded run as a tree
  schema [name]        print a JSON Schema (case, verdict, run, world, ...); --project for your agents and plugins
  init                 create a config, an example case and a CI workflow
  import <source>      turn production traces into tests (langfuse:<id>, langsmith:<id>, braintrust:<id>, a file)
  diff <a> <b>         compare two runs: tool steps, arguments, output, cost and latency
  migrate [globs...]   upgrade pre-v1 cases and fixtures
  ui [dir]             serve the results directory to the viewer on 127.0.0.1:7073
  results reindex      rebuild the results directory's indexes

Run \`viewport-evals <command> --help\` for options. Docs: https://docs.getviewport.com/evals
`;

type Command = (args: readonly string[], io: CliIo) => Promise<number>;

export const COMMANDS: Readonly<Record<string, Command>> = {
  run: runCommand,
  validate: validateCommand,
  show: showCommand,
  schema: schemaCommand,
  init: initCommand,
  import: importCommand,
  diff: diffCommand,
  migrate: migrateCommand,
  ui: uiCommand,
  results: resultsCommand,
  conformance: conformanceCommand,
};

export async function main(argv: readonly string[], partial: Partial<CliIo> = {}): Promise<number> {
  const io: CliIo = { ...defaultIo(), ...partial };
  const [name, ...args] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") {
    io.stdout.write(HELP);
    return name === undefined ? EXIT.usage : EXIT.ok;
  }
  if (name === "--version" || name === "-v") {
    io.stdout.write(`${VERSION}\n`);
    return EXIT.ok;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.stderr.write(`unknown command "${name}"\n\n${HELP}`);
    return EXIT.usage;
  }
  try {
    return await command(args, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr.write(`viewport-evals ${name}: ${err.message}\n`);
      return EXIT.usage;
    }
    if (err instanceof SpecError) {
      io.stderr.write(`${err.issues.map(formatIssue).join("\n")}\n`);
      return EXIT.usage;
    }
    if (err instanceof ViewportError) {
      io.stderr.write(`${err.code}: ${err.message}\n`);
      return EXIT.usage;
    }
    throw err;
  }
}
