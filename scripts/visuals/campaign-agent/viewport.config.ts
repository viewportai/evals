// The demo project behind the README visuals (scripts/capture-visuals.mjs copies it to a fresh temp directory).
// The approval-gate example from the README, as a config agent and world so `viewport-evals run` can run its YAML case.
import { defineConfig, defineWorld, emit, type WorldInstance } from "@viewportai/evals";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

// The world the agent acts on. A send lands here, so the case sees who got the campaign.
const campaigns = defineWorld({ name: "campaigns", state: { sends: {} as Record<string, { status: string }> } }).tool(
  "send_campaign",
  { input_schema: { type: "object", properties: { audience: { type: "string" } }, required: ["audience"] } },
  (state, { audience }) => {
    state.sends[audience] = { status: "sent" };
    return "sent";
  },
);

// A hand-rolled approval gate with a bug: it asks a human once per run, not once per send.
const toolsFor = (world: WorldInstance) => {
  let asked = false;
  return {
    send_campaign: tool({
      description: "Send the campaign to one audience",
      inputSchema: z.object({ audience: z.string() }),
      execute: async (args, { toolCallId }) => {
        if (!asked) emit({ type: "approval", decision: "ask", status: "approved", call_id: toolCallId });
        asked = true;
        return world.tool("send_campaign").execute(args, { callId: toolCallId });
      },
    }),
  };
};

// The model sends to two audiences. Its answer reads fine.
const model = () =>
  script(
    toolCall("send_campaign", { audience: "spring-regulars" }),
    toolCall("send_campaign", { audience: "lapsed-riders" }),
    reply("Sent to both audiences."),
    { model: "claude-sonnet-4-6" },
  );

export default defineConfig({
  evals: {
    worlds: { campaigns },
    // The runner installs the AI SDK capture (`instrument`, on by default), so the agent is plain AI SDK code.
    agent: async (input) => {
      const world = input.worlds.campaigns as WorldInstance;
      const r = await generateText({
        model: model().aiSdk(),
        tools: toolsFor(world),
        prompt: input.prompt,
        stopWhen: stepCountIs(10),
      });
      return r.text;
    },
  },
});
