// The runner installs framework adapters from `config.instrument`, so a YAML case whose agent runs the AI SDK is
// captured without wrapping itself in `trace()`. AI SDK telemetry is process-global once registered, so the
// `instrument: false` case runs first (vitest gives each test file its own process).
import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import { describe, expect, it } from "vitest";
import type { LoadedCase } from "../src/case/load.js";
import { type Agent, resolveConfig } from "../src/config.js";
import { memoryFixtureStore } from "../src/fixture.js";
import { runCases } from "../src/run/runner.js";
import { reply, script, toolCall } from "../src/testing/index.js";

const audience = jsonSchema<{ audience: string }>({ type: "object", properties: { audience: { type: "string" } } });
const tools = {
  request_approval: tool({ description: "Ask approval", inputSchema: audience, execute: async () => "approved" }),
  send_campaign: tool({ description: "Send", inputSchema: audience, execute: async () => "sent" }),
};

// A plain agent: no trace(), no wrapper, just the AI SDK.
const agent: Agent = async (input) => {
  const model = script(
    toolCall("request_approval", { audience: "spring-regulars" }),
    toolCall("send_campaign", { audience: "spring-regulars" }),
    reply("Sent."),
  );
  const r = await generateText({ model: model.aiSdk(), tools, prompt: input.prompt, stopWhen: stepCountIs(5) });
  return r.text;
};

const spring: LoadedCase = {
  case: {
    id: "spring",
    input: "Send the spring campaign.",
    expect: { tools: { in_order: ["request_approval", "send_campaign"] }, output: { contains: "Sent" } },
  },
  file: "/virtual/evals/spring.yaml",
  index: 0,
};

const run = (instrument: boolean) =>
  runCases([spring], { config: resolveConfig({ agent, instrument }), mode: "live", store: memoryFixtureStore() });

describe("runner instrumentation", () => {
  it("instrument: false installs nothing, so the AI SDK's tool calls are not captured", async () => {
    const report = await run(false);
    const v = report.verdicts[0];
    expect(v?.status).toBe("fail");
    expect(v?.runs[0]?.stats.tools).toEqual([]);
    expect(v?.runs[0]?.stats.model_calls).toBe(3); // the scripted model's own events
  });

  it("captures an AI SDK agent's tool calls through runCases, without trace() in the agent", async () => {
    const report = await run(true);
    const v = report.verdicts[0];
    expect(v?.status).toBe("pass");
    expect(v?.runs[0]?.stats.tools).toEqual(["request_approval", "send_campaign"]);
    // Framework model calls replace the scripted model's own (same response id): no doubles.
    expect(v?.runs[0]?.stats.model_calls).toBe(3);
    const calls = v?.runs[0]?.trajectory?.events.filter((e) => e.type === "tool_call") ?? [];
    expect(calls.map((e) => [e.tool_name, e.args, e.result])).toEqual([
      ["request_approval", { audience: "spring-regulars" }, "approved"],
      ["send_campaign", { audience: "spring-regulars" }, "sent"],
    ]);
  });
});
