// Assertion plugins: your own checks, used from YAML as `use: [name]` or `use: [{ name: options }]`.
// Python counterpart: examples/python/plugins/main.py
import assert from "node:assert/strict";
import { defineAssertion, memoryFixtureStore, parseCaseFile, resolveConfig, runCases } from "@viewportai/evals";
import { reply, script } from "@viewportai/evals/testing";
import { z } from "zod";

// #region define
// Options are validated with any Standard Schema (zod, valibot, arktype). Return a boolean or { passed, message }.
const maxWords = defineAssertion({
  options: z.object({ max: z.number().int().positive() }),
  check: ({ trajectory, options }) => {
    const n = String(trajectory.output ?? "")
      .split(/\s+/)
      .filter(Boolean).length;
    return { passed: n <= options.max, message: `${n} words (max ${options.max})` };
  },
});

const noPhoneNumbers = defineAssertion({
  check: ({ trajectory }) => !/\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/.test(String(trajectory.output ?? "")),
});
// #endregion define

// #region register
// In viewport.config.ts: export default defineConfig({ evals: { agent, assertions: { "max-words": maxWords, ... } } })
const config = resolveConfig({
  agent: async (input) => {
    const client = script(reply("Refund R-1001 is on its way. Call us at 555-010-0199 with questions.")).anthropic();
    const msg = await client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 256,
      messages: [{ role: "user", content: input.prompt }],
    });
    return msg.content[0]?.type === "text" ? msg.content[0].text : "";
  },
  assertions: { "max-words": maxWords, "no-phone-numbers": noPhoneNumbers },
});
// #endregion register

// #region use
const cases = parseCaseFile(
  `
id: short-reply
input: "My order A-1001 arrived damaged."
expect:
  use:
    - max-words: { max: 20 }
    - no-phone-numbers
`,
  "evals/short-reply.yaml",
);
const report = await runCases(cases, { config, store: memoryFixtureStore(), mode: "auto" });
const lines = report.verdicts[0]?.runs[0]?.assertions.map(
  (a) => `${a.passed ? "pass" : "FAIL"} ${a.name}: ${a.message}`,
);
console.log(lines?.join("\n"));
// pass use:max-words: 12 words (max 20)
// FAIL use:no-phone-numbers: failed
assert.equal(report.verdicts[0]?.status, "fail");
// #endregion use
