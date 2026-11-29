// The demo project behind the README visuals (scripts/capture-visuals.mjs copies it to /tmp/demo/campaign-agent).
// The approval-gate example from the README, as a config agent so `viewport-evals run` can run its YAML case.
import { defineConfig } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

const audience = z.object({ audience: z.string() });
const tools = {
  request_approval: tool({
    description: "Ask a human to approve one send",
    inputSchema: audience,
    execute: async () => "approved",
  }),
  send_campaign: tool({
    description: "Send the campaign to one audience",
    inputSchema: audience,
    execute: async () => "sent",
  }),
};

// The model asks approval for one audience, then sends to two.
const model = () =>
  script(
    toolCall("request_approval", { audience: "spring-regulars" }),
    toolCall("send_campaign", { audience: "spring-regulars" }),
    toolCall("send_campaign", { audience: "lapsed-riders" }),
    reply("Sent to both audiences."),
  );

export default defineConfig({
  evals: {
    // The runner installs the AI SDK capture (`instrument`, on by default), so the agent is plain AI SDK code.
    agent: async (input) => {
      const r = await generateText({ model: model().aiSdk(), tools, prompt: input.prompt, stopWhen: stepCountIs(10) });
      return r.text;
    },
  },
});
