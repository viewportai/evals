import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CliIo } from "../../src/cli/io.js";
import { main } from "../../src/cli/main.js";

/** A temp project with the given files. */
export function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "vpe-cli-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

/** Run the CLI in process. */
export async function cli(args: string[], cwd: string, extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, {
    cwd,
    env: {},
    stdout: { write: (s: string) => out.push(s) },
    stderr: { write: (s: string) => err.push(s) },
    ...extra,
  });
  return { code, out: out.join(""), err: err.join("") };
}

/** A config whose agent returns a whole trajectory: one model call, then the tools named in the prompt. */
export const AGENT_CONFIG = `const T = "https://getviewport.com/schemas/trajectory/v1.json";
export default {
  evals: {
    agent: ({ prompt }) => {
      const tools = prompt.split(" ").filter((w) => w.startsWith("t:")).map((w) => w.slice(2));
      return {
        $schema: T,
        output: "echo " + prompt,
        events: [
          { type: "model_call", model: "toy", usage: { input_tokens: 100, output_tokens: 20, cost_usd: 0.00123 } },
          ...tools.map((t) => ({ type: "tool_call", tool_name: t, args: { q: prompt } })),
        ],
      };
    },
    pricing: { toy: { input: 1, output: 1 } },
  },
};
`;
