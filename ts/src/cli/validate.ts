/** `viewport-evals validate`: load and check case files without running anything. */
import { formatIssue, SpecError } from "@viewportai/core";
import { loadCases } from "../case/files.js";
import { loadConfig } from "../config.js";
import { parse } from "./args.js";
import { type CliIo, EXIT, warnTo } from "./io.js";

export const VALIDATE_HELP = `Usage: viewport-evals validate [globs...] [--config <path>]

Load and validate case files. Prints every issue as file:line:column path: message. Exits 2 on any issue.
`;

export async function validateCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, { config: { type: "string" }, help: { type: "boolean", short: "h" } });
  if (values.help) {
    io.stdout.write(VALIDATE_HELP);
    return EXIT.ok;
  }
  const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env });
  try {
    const cases = positionals.length
      ? await loadCases(positionals, { cwd: io.cwd, onWarning: warnTo(io) })
      : await loadCases(config.cases, { cwd: config.rootDir, onWarning: warnTo(io) });
    // Warnings never fail validation; one policy file referenced twice warns once.
    const warned = new Set<string>();
    for (const w of cases.flatMap((c) => c.warnings ?? [])) {
      const line = `warning: ${formatIssue(w)} (${w.code})`;
      if (!warned.has(line)) io.stdout.write(`${line}\n`);
      warned.add(line);
    }
    for (const { case: c, file } of cases) {
      // The common misreading: a bare number on a Range means exactly N, not at most N.
      const mc = c.expect?.model_calls;
      if (typeof mc === "number" && mc > 0) {
        io.stdout.write(
          `${file} ${c.id}: hint: expect.model_calls: ${mc} means exactly ${mc} model calls; did you mean { max: ${mc} }?\n`,
        );
      }
    }
    const files = new Set(cases.map((c) => c.file)).size;
    io.stdout.write(
      `${cases.length} case${cases.length === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}: valid\n`,
    );
    return EXIT.ok;
  } catch (err) {
    if (!(err instanceof SpecError)) throw err;
    for (const issue of err.issues) io.stdout.write(`${formatIssue(issue)}\n`);
    io.stdout.write(`${err.issues.length} issue${err.issues.length === 1 ? "" : "s"}\n`);
    return EXIT.usage;
  }
}
