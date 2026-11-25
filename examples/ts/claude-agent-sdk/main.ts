// Claude Agent SDK: the real Claude Code child process, a scripted model behind a local server, no keys.
// The SDK's platform binary is an optional dependency; without it this example says so and exits.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { trace } from "@viewportai/evals";
import { query } from "@viewportai/evals/claude-agent-sdk";
import { reply, script, toolCall } from "@viewportai/evals/testing";

try {
  const sdk = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
  createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
} catch {
  console.log(`skipped: no Claude Code binary for ${process.platform}-${process.arch}`);
  process.exit(0);
}

// #region agent
// `query` from the adapter has the SDK's signature. It merges capture hooks into your options (yours still run)
// and reads model calls, cost and the final result from the message stream.
async function runAgent(prompt: string, options: Options): Promise<string | undefined> {
  for await (const message of query({ prompt, options })) {
    if (message.type === "result" && message.subtype === "success") return message.result;
  }
  return undefined;
}
// #endregion agent

// #region test
// The scripted model is served on 127.0.0.1; `env` points the child process at it.
const model = script(
  toolCall("Bash", { command: "echo A-1001", description: "Print the order id" }),
  reply("Order A-1001 is on file."),
  { model: "claude-sonnet-4-6" },
);
const server = await model.claudeAgentSdk();
try {
  const options: Options = {
    cwd: mkdtempSync(join(tmpdir(), "viewport-example-")),
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    env: { ...process.env, ...server.env },
  };
  const t = await trace(() => runAgent("Print the order id A-1001.", options), { fixture: false });

  assert.equal(t.output, "Order A-1001 is on file.");
  assert.deepEqual(t.toolNames, ["Bash"]);
  assert.ok(t.called("Bash", { command: "echo A-1001" }));
  assert.equal(t.modelCalls.length, 2);
  model.assertConsumed();
} finally {
  await server.close();
}
// #endregion test
