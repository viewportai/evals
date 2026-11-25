// Record once, replay offline: a YAML case recorded against a model server, then replayed with the server gone.
// The "provider" here is a scripted model served over real HTTP on 127.0.0.1, so the example needs no keys; with
// a real provider the flow is identical and no extra host is needed.
// Python counterpart: examples/python/record-replay/main.py
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { memoryFixtureStore, parseCaseFile, resolveConfig, runCases } from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, serveScript, toolCall } from "@viewportai/evals/testing";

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

// #region setup
const server = await serveScript(
  script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("Refund R-1001 for $42.50 is on its way."),
    { model: "claude-sonnet-4-6" },
  ),
);
const client = new Anthropic({ apiKey: "fake", baseURL: server.url, maxRetries: 0 });

const cases = parseCaseFile(
  `
id: refund-happy-path
input: "My order A-1001 arrived damaged."
expect:
  tools: { exactly: [lookup_order, issue_refund] }
  model_calls: 3
  output: { contains: R-1001 }
`,
  "evals/refund-happy-path.yaml",
);
const config = resolveConfig({
  agent: (input) => supportAgent(client, input.prompt),
  // Model provider hosts are recorded by default. The local stand-in is not one, so add it.
  replay: { hosts: ["127.0.0.1"] },
});
const store = memoryFixtureStore(); // the default store writes evals/__fixtures__/<id>.fixture.json
// #endregion setup

// #region record
const recorded = await runCases(cases, { config, store, mode: "record" });
assert.equal(recorded.verdicts[0]?.status, "pass");
assert.equal(recorded.recorded, 1);
const [path, fixture] = [...store.files][0] ?? [];
assert.equal(path, "evals/__fixtures__/refund-happy-path.fixture.json");
assert.equal(fixture?.runs[0]?.exchanges?.length, 3); // three model round trips, stored as HTTP exchanges
// #endregion record

// #region replay
await server.close(); // nothing answers on that port any more
const replayed = await runCases(cases, { config, store, mode: "replay", ci: true });
assert.equal(replayed.verdicts[0]?.status, "pass"); // the agent ran for real; the model was the recording
assert.equal(replayed.recorded, 0);
// #endregion replay

// #region rescore
// New expectations on the stored trajectory, without running the agent at all.
const stricter = parseCaseFile(
  `
id: refund-happy-path
input: "My order A-1001 arrived damaged."
expect:
  model_calls: { max: 2 }
`,
  "evals/refund-happy-path.yaml",
);
const rescored = await runCases(stricter, { config, store, mode: "rescore" });
assert.equal(rescored.verdicts[0]?.status, "fail");
console.log(rescored.verdicts[0]?.runs[0]?.assertions.map((a) => `${a.name}: ${a.message}`).join("\n"));
// model_calls: expected <= 2 model calls; got 3
// #endregion rescore
