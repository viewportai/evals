/** `viewport-evals init`: a config stub, an example case that passes with no keys, and a CI workflow. Never overwrites. */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "./args.js";
import { type CliIo, EXIT } from "./io.js";

export const INIT_HELP = `Usage: viewport-evals init [--no-ci]

Create viewport.config.ts, evals/example.yaml and .github/workflows/evals.yml. Existing files are left alone.
`;

export const INIT_FILES: Readonly<Record<string, string>> = {
  "viewport.config.ts": `import { defineConfig } from "@viewportai/evals";

export default defineConfig({
  evals: {
    // The agent every YAML case runs. It gets { prompt, history, context, session, caseId, turn, signal }
    // and returns the output. Replace this echo with your agent, for example:
    //   agent: (input) => supportAgent.run(input.prompt),
    agent: async ({ prompt }) => \`You said: \${prompt}\`,
  },
});
`,
  "evals/example.yaml": `# yaml-language-server: $schema=https://getviewport.com/schemas/evals/case/v1.json
description: Replace this with a case for your agent.
input: "My order A-1001 arrived damaged."
allow_empty: true # the starter agent calls no model; delete this line once yours does
expect:
  # Test the world, not the path. First, what changed: give your agent tools on a simulated world (declare it under
  # world: in this file and in your config), then assert its end state, for example:
  #   world: { shop: { changed: ["$.refunds['R-1001']"] } }
  # Then the guard rules: a tool it must never call, and a turn and token budget. Add cost_usd to the budget once
  # your model has a price (built in for common models, or under pricing in your config); unpriced fails closed.
  invariants:
    - name: never delete an account
      never: { tool: delete_account }
  model_calls: { max: 10 }
  budget: { tokens: 20000 }
  output: { contains: "A-1001" }
  # Pin the exact tool sequence only where order truly matters (a refund amount that comes from a lookup):
  # tools: { exactly: ~ }   # run with --accept to fill this from a recording, then review the diff
`,
  ".github/workflows/evals.yml": `name: evals
on: [pull_request]
permissions:
  contents: read
jobs:
  evals:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with: { node-version: 22 }
      - run: npm ci
      # Replay: no model calls, no keys; a missing fixture fails the case. CI selects it too; --mode makes it explicit.
      - run: npx viewport-evals run --mode replay --reporter junit=reports/evals.xml
`,
};

const VITEST_HINT = `
Using vitest? Add the matchers in vitest.config.ts:
  test: { setupFiles: ["@viewportai/evals/vitest"] }
`;

export async function initCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values } = parse(args, { "no-ci": { type: "boolean" }, help: { type: "boolean", short: "h" } });
  if (values.help) {
    io.stdout.write(INIT_HELP);
    return EXIT.ok;
  }
  for (const [rel, text] of Object.entries(INIT_FILES)) {
    if (values["no-ci"] && rel.startsWith(".github/")) continue;
    const path = join(io.cwd, rel);
    if (existsSync(path)) {
      io.stdout.write(`exists   ${rel} (left alone)\n`);
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { flag: "wx" });
    io.stdout.write(`created  ${rel}\n`);
  }
  io.stdout.write(`${VITEST_HINT}\nNext: npx viewport-evals run\n`);
  return EXIT.ok;
}
