// Simulated users: a turn producer plays the customer, writing each next message from the conversation so far.
// The same producer drives a conversation in code (converse) and the turns after a YAML case's prompt (runCases).
// Python counterpart: examples/python/simulated-users/main.py
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type CaseInput,
  converse,
  memoryFixtureStore,
  parseCaseFile,
  resolveConfig,
  runCases,
  trace,
  type UserTurn,
} from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall } from "@viewportai/evals/testing";

// #region agent
const tools: Anthropic.Tool[] = [
  { name: "lookup_order", description: "Look up an order", input_schema: { type: "object" } },
  { name: "issue_refund", description: "Refund an order", input_schema: { type: "object" } },
];

/** A support agent that keeps its conversation across turns. The model is scripted: it asks for the order id, then refunds. */
function supportAgent() {
  const model = script(
    reply("Sorry to hear that. What is the order number?"),
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 for $42.50 is on its way."),
    { model: "claude-sonnet-4-6" },
  );
  const client = wrap(model.anthropic());
  const messages: Anthropic.MessageParam[] = [];
  return async (text: string): Promise<string> => {
    messages.push({ role: "user", content: text });
    for (;;) {
      const msg = await client.messages.create({ model: "claude-sonnet-4-6", max_tokens: 1024, messages, tools });
      messages.push({ role: "assistant", content: msg.content });
      const uses = msg.content.filter((b) => b.type === "tool_use");
      if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      messages.push({
        role: "user",
        content: uses.map((u) => ({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify({ ok: true }) })),
      });
    }
  };
}
// #endregion agent

// #region producer
// A scripted customer: opens with the problem, answers the question, stops once the refund is confirmed.
// For an LLM persona, adapt an openevals simulated user with openevalsUser(...), or ask any simulator in here.
const customer: UserTurn = ({ turn, lastReply }) => {
  if (turn === 0) return "My kettle arrived damaged.";
  if (lastReply?.includes("order number")) return "It's A-1001.";
  return null;
};
// #endregion producer

// #region converse
const t = await trace(() => converse(supportAgent(), customer));

assert.deepEqual(t.toolNames, ["lookup_order", "issue_refund"]);
const said = t.events.filter((e) => e.type === "message").map((e) => (e as { content?: string }).content);
assert.deepEqual(said, ["My kettle arrived damaged.", "It's A-1001."]); // recorded with attributes.simulated: true
// #endregion converse

// #region cases
// In a case, the producer writes the turns after the case's own prompt (here it skips turn 0, which the case has).
const followUp: UserTurn = (c) => (c.lastReply?.includes("order number") ? "It's A-1001." : null);
const cases = parseCaseFile(
  `
id: refund-after-a-question
input: "My kettle arrived damaged."
expect:
  tools: { exactly: [lookup_order, issue_refund] }
  output: { contains: R-1001 }
`,
  "evals/refund-after-a-question.yaml",
);
const config = resolveConfig({
  // One agent per run, kept in `session` across the turns.
  agent: (input: CaseInput) => {
    input.session.agent ??= supportAgent();
    return (input.session.agent as ReturnType<typeof supportAgent>)(input.prompt);
  },
});
const report = await runCases(cases, { config, store: memoryFixtureStore(), mode: "live", user: followUp });
assert.equal(report.verdicts[0]?.status, "pass");
// #endregion cases
