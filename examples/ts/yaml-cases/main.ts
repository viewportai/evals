// YAML cases from code: load a suite, run it against a registered agent, read the report.
// The CLI (`viewport-evals run`) and `describeCases` in vitest do exactly this.
// Python counterpart: examples/python/yaml-cases/main.py
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type CaseInput,
  loadCases,
  memoryFixtureStore,
  resolveConfig,
  runCases,
  verdictLines,
} from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall } from "@viewportai/evals/testing";

// #region agent
const tools: Anthropic.Tool[] = [
  { name: "lookup_order", description: "Look up an order", input_schema: { type: "object" } },
  { name: "issue_refund", description: "Refund an order", input_schema: { type: "object" } },
];
const results: Record<string, unknown> = {
  lookup_order: { status: "delivered", total: 42.5 },
  issue_refund: { refund_id: "R-1001" },
};

/** A tool-use loop on the Messages API. `wrap` makes every model call and tool call visible. */
async function supportAgent(client: Anthropic, messages: Anthropic.MessageParam[]): Promise<string> {
  const model = wrap(client);
  for (;;) {
    const msg = await model.messages.create({ model: "claude-sonnet-4-6", max_tokens: 1024, messages, tools });
    messages.push({ role: "assistant", content: msg.content });
    const uses = msg.content.filter((b) => b.type === "tool_use");
    if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    messages.push({
      role: "user",
      content: uses.map((u) => ({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(results[u.name]) })),
    });
  }
}

/** Stands in for the model: asks for an order id until it sees one, then looks it up and refunds it. */
const fakeModel = (prompt: string) =>
  /A-\d+/.test(prompt)
    ? script(
        toolCall("lookup_order", { order_id: "A-1001" }),
        toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
        reply("Refund R-1001 for $42.50 is on its way."),
        { model: "claude-sonnet-4-6" },
      ).anthropic()
    : script(reply("Sorry to hear that. What is the order number?"), { model: "claude-sonnet-4-6" }).anthropic();
// #endregion agent

// #region case-input
// The registered agent runs once per turn. `session` persists across the turns of one run.
async function agent(input: CaseInput): Promise<string> {
  const messages = (input.session.messages ??= []) as Anthropic.MessageParam[];
  messages.push({ role: "user", content: input.prompt });
  return supportAgent(fakeModel(input.prompt), messages);
}
// #endregion case-input

// #region run
const cases = await loadCases("evals/**/*.yaml", { cwd: import.meta.dirname });
const config = resolveConfig({ agent });
const report = await runCases(cases, { config, store: memoryFixtureStore(), mode: "auto" });

for (const v of report.verdicts) console.log(verdictLines(v).join("\n"));
// PASS damaged-order  ...
// PASS asks-for-the-order  ...
assert.ok(report.ok);
assert.deepEqual(report.verdicts[0]?.tags, ["refunds", "golden"]); // suite tags union with the case's
// #endregion run
