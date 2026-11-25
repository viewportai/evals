/** Hidden: `viewport-evals conformance [--emit] [root]`. Runs spec/conformance; `--emit` prints one JSON line per vector. */
import { resolve } from "node:path";
import { stableJson } from "@viewportai/core";
import { emitLines, runConformance } from "../conformance.js";
import { parse } from "./args.js";
import { type CliIo, EXIT } from "./io.js";

export async function conformanceCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, { emit: { type: "boolean" } });
  const outputs = await runConformance(resolve(io.cwd, positionals[0] ?? "spec/conformance"));
  if (values.emit) {
    io.stdout.write(emitLines(outputs));
    return EXIT.ok;
  }
  const differs = (a: unknown, b: unknown) => stableJson(a) !== stableJson(b);
  const pending = outputs.filter((o) => o.expected === undefined);
  const failing = outputs.filter((o) => o.expected !== undefined && differs(o.output, o.expected));
  for (const o of pending) io.stdout.write(`PENDING ${o.id}\n`);
  for (const o of failing) io.stdout.write(`FAIL ${o.id}\n`);
  io.stdout.write(`${outputs.length - pending.length - failing.length} of ${outputs.length} vectors match\n`);
  return pending.length || failing.length ? EXIT.failed : EXIT.ok;
}
