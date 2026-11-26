// Coding agent: a Claude Agent SDK agent fixes a bug in a small repo and runs its tests. The real Claude Code child
// process does the work (Read, Edit and Bash run for real in a temp workspace); only the model is scripted, served
// on 127.0.0.1. Python counterpart: examples/python/coding-agent/main.py
import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { contains, endsWith, startsWith, trace } from "@viewportai/evals";
import { query } from "@viewportai/evals/claude-agent-sdk";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { afterAll, expect, test } from "vitest";

// #region agent
// `query` from the adapter has the SDK's signature. It merges capture hooks into your options (yours still run) and
// reads model calls, cost and the final result from the message stream.
async function codingAgent(prompt: string, options: Options): Promise<string | undefined> {
  for await (const message of query({ prompt, options })) {
    if (message.type === "result" && message.subtype === "success") return message.result;
  }
  return undefined;
}
// #endregion agent

// #region workspace
// A tiny repo with a failing test: "Ride Report: Day 2!" slugifies to "ride-report--day-2".
const repo = mkdtempSync(join(tmpdir(), "viewport-coding-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));
const slug = join(repo, "slug.mjs");
writeFileSync(
  slug,
  `export const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/^-|-$/g, "");\n`,
);
writeFileSync(
  join(repo, "slug.test.mjs"),
  `import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "./slug.mjs";

test("collapses punctuation runs", () => assert.equal(slugify("Ride Report: Day 2!"), "ride-report-day-2"));
`,
);
// #endregion workspace

// #region test
test("fixes the slug bug and runs the tests", async () => {
  const model = script(
    toolCall("Read", { file_path: slug }),
    toolCall("Edit", { file_path: slug, old_string: "[^a-z0-9]/g", new_string: "[^a-z0-9]+/g" }),
    toolCall("Bash", { command: "node --test", description: "Run the tests" }),
    reply("Fixed: slugify now collapses runs of punctuation into one dash. The test passes."),
    { model: "claude-sonnet-4-6" },
  );
  const server = await model.claudeAgentSdk(); // serves the script; `env` points Claude Code at it
  const options: Options = {
    cwd: repo,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    env: { ...process.env, ...server.env },
  };

  // The model is a script, so there is nothing to record or replay.
  const t = await trace(() => codingAgent("The slug test fails. Fix slugify and run the tests.", options), {
    fixture: false,
  }).finally(() => server.close());

  expect(t.toolNames).toEqual(["Read", "Edit", "Bash"]);
  expect(t).toHaveCalledTool("Edit", { file_path: endsWith("slug.mjs"), new_string: contains("]+") });
  expect(t).toHaveCalledTool("Bash", { command: startsWith("node --test") });
  expect(t).not.toHaveCalledTool("Write");
  expect(t).toHaveModelCalls(4);
  expect(t).toBeWithinBudget({ tokens: 4000, cost_usd: 0.05 });

  // The edit really happened, and the real test run saw it.
  expect(readFileSync(slug, "utf8")).toContain("[^a-z0-9]+/g");
  expect(JSON.stringify(t.calls("Bash")[0]?.result)).toContain("pass 1");
  model.assertConsumed();
});
// #endregion test
