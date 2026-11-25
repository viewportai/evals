// Matchers: one plain-data language for `t.called`, `t.meets` and YAML `expect:`. Runs with no keys.
// Python counterpart: examples/python/matchers/main.py
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { anyOf, lte, regex, trace } from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall } from "@viewportai/evals/testing";

// #region agent
const tools: Anthropic.Tool[] = [
  { name: "lookup_order", description: "Look up an order", input_schema: { type: "object" } },
  { name: "issue_refund", description: "Refund an order", input_schema: { type: "object" } },
];
const results: Record<string, unknown> = {
  lookup_order: { status: "delivered", total: 42.5 },
  issue_refund: { refund_id: "R-1001", status: "issued" },
};

/** A tool-use loop on the Messages API. `wrap` makes every model call and tool call visible. */
async function supportAgent(client: Anthropic, prompt: string): Promise<string> {
  const model = wrap(client);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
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
// #endregion agent

const model = script(
  toolCall("lookup_order", { order_id: "A-1001" }),
  toolCall("issue_refund", { order_id: "A-1001", amount: 42.5, reason: "Damaged on arrival" }),
  reply("Refund R-1001 for $42.50 is on its way."),
  { model: "claude-sonnet-4-6" },
);
// #region trace
const t = await trace(() => supportAgent(model.anthropic(), "My order A-1001 arrived damaged."));
// #endregion trace

// #region called
// Plain values match by equality, objects match partially, helpers build operator objects.
assert.ok(t.called("issue_refund", { order_id: "A-1001" }));
assert.ok(t.called("issue_refund", { order_id: regex("^A-\\d+$"), amount: lte(100) }));
assert.ok(t.called("lookup_order", { order_id: anyOf("A-1001", "A-2002") }));
assert.equal(t.called("issue_refund", { amount: lte(10) }), false);
assert.equal(t.called("delete_account"), false);
// #endregion called

// #region meets
// The full `expect:` shape, inline. Helpers and literal operator objects are the same document.
const check = await t.meets({
  tools: {
    exactly: ["lookup_order", "issue_refund"],
    no_errors: true,
    calls: [
      {
        tool_name: "issue_refund",
        args: { amount: { gt: 0, lte: 100 }, reason: { icontains: "damaged" } },
        which: "all",
      },
    ],
  },
  model_calls: { max: 3 },
  budget: { tokens: 2000, cost_usd: 0.01 },
  output: [{ contains: "R-1001" }, { not: { icontains: "sorry" } }],
});
assert.ok(check.passed, check.message);
// #endregion meets

// #region failure
// A failed check explains itself: one line per failed assertion.
const miss = await t.meets({ tools: { exactly: ["lookup_order"] }, model_calls: 2 });
assert.equal(miss.passed, false);
console.log(miss.message);
// tools.exactly: expected exactly lookup_order; got lookup_order > issue_refund
// model_calls: expected exactly 2 model calls; got 3
// #endregion failure
model.assertConsumed();
