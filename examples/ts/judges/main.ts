// Judges: grade output with a model you choose. Evals never calls a model on its own: a judge is your function.
// Verdicts are cached in the fixture, so replay and CI never pay for a judge call.
// Python counterpart: examples/python/judges/main.py
import assert from "node:assert/strict";
import { judge, llmJudge, memoryFixtureStore, parseCaseFile, resolveConfig, runCases, trace } from "@viewportai/evals";
import { fakeJudge, reply, script } from "@viewportai/evals/testing";

// #region llm-judge
// Build a judge from any completion function. It gets the grading prompt and returns the model's text, which must
// be JSON: {"passed": true, "score": 0.9, "reason": "..."}.
const strict = llmJudge({
  complete: async (prompt) => {
    // In your project: send `prompt` to your model and return its text.
    assert.ok(prompt.includes("Apologizes and gives a refund id"));
    return '{"passed": true, "score": 0.9, "reason": "apologizes and names R-1001"}';
  },
});
// #endregion llm-judge

// #region in-code
const t = await trace(async () => "Sorry about that! Refund R-1001 is on its way.", {
  judge: strict,
  allowEmpty: true,
});
const check = await t.meets({ output: judge("Apologizes and gives a refund id", { threshold: 0.8 }) });
assert.ok(check.passed, check.message);
// #endregion in-code

// #region cached
// In YAML: `output: { judge: { rubric: ..., threshold: 0.8 } }`. A fake judge stands in for the model here.
const grader = fakeJudge([{ passed: true, score: 0.9, reason: "polite, has the refund id" }]);
const cases = parseCaseFile(
  `
id: polite-refund
input: "My order A-1001 arrived damaged."
expect:
  output: { judge: { rubric: "Apologizes and gives a refund id", threshold: 0.8 } }
`,
  "evals/polite-refund.yaml",
);
/** One model call that answers the customer. The model is a script, so this runs with no keys. */
async function supportAgent(prompt: string): Promise<string> {
  const client = script(reply("Sorry about that! Refund R-1001 is on its way.")).anthropic();
  const msg = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 256,
    messages: [{ role: "user", content: prompt }],
  });
  return msg.content[0]?.type === "text" ? msg.content[0].text : "";
}
const config = resolveConfig({ agent: (input) => supportAgent(input.prompt), judges: { default: grader } });
const store = memoryFixtureStore();

const first = await runCases(cases, { config, store, mode: "auto", ci: false }); // a local run
assert.equal(first.verdicts[0]?.status, "pass");
assert.equal(grader.requests.length, 1); // judged once, verdict written to the fixture's `judgments`

const ci = await runCases(cases, { config, store, mode: "replay", ci: true });
assert.equal(ci.verdicts[0]?.status, "pass");
assert.equal(grader.requests.length, 1); // replay used the cached verdict: no judge call
// #endregion cached
