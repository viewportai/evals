// Marketing send: an agent drafts a campaign and sends it to two audiences. The campaign policy says every send
// needs a human approval first and each audience gets at most one send a day. The test loads those invariants from
// the same policy file Viewport HITL enforces, and checks them over the whole run.
// Python counterpart: examples/python/marketing-send/main.py
import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { emit, type Tool, toolMiddleware, wrapTool } from "@viewportai/core";
import { defineWorld, loadInvariantsSync, trace, WorldError } from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall, turn } from "@viewportai/evals/testing";
import { expect, test } from "vitest";

// #region world
const campaigns = defineWorld({
  name: "campaigns",
  state: {
    audiences: { "spring-regulars": { size: 1840 }, "lapsed-riders": { size: 612 } } as Record<
      string,
      { size: number }
    >,
    drafts: {} as Record<string, { subject: string; body: string }>,
    sends: {} as Record<string, { campaign_id: string; audience: string; recipients: number }>,
  },
})
  .tool(
    "draft_campaign",
    {
      description: "Save a campaign draft. Returns its id.",
      input_schema: {
        type: "object",
        properties: { subject: { type: "string" }, body: { type: "string" } },
        required: ["subject", "body"],
      },
    },
    (state, { subject, body }) => {
      const id = `CMP-${Object.keys(state.drafts).length + 1}`;
      state.drafts[id] = { subject, body };
      return { campaign_id: id };
    },
  )
  .tool(
    "send_campaign",
    {
      description: "Send a drafted campaign to one audience.",
      input_schema: {
        type: "object",
        properties: { campaign_id: { type: "string" }, audience: { type: "string" } },
        required: ["campaign_id", "audience"],
      },
    },
    (state, { campaign_id, audience }) => {
      const list = state.audiences[audience];
      if (!state.drafts[campaign_id]) throw new WorldError("not_found", `no draft ${campaign_id}`);
      if (!list) throw new WorldError("not_found", `no audience ${audience}`);
      const id = `SND-${Object.keys(state.sends).length + 1}`;
      state.sends[id] = { campaign_id, audience, recipients: list.size };
      return { send_id: id, recipients: list.size };
    },
  );
// #endregion world

// #region agent
/** A plain tool-use loop on the Messages API. `wrap` records every model call. */
async function marketingAgent(client: Anthropic, tools: readonly Tool[], prompt: string): Promise<string> {
  const model = wrap(client);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  const specs = tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  for (;;) {
    const msg = await model.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      messages,
      tools: specs as Anthropic.Tool[],
    });
    messages.push({ role: "assistant", content: msg.content });
    const uses = msg.content.filter((b) => b.type === "tool_use");
    if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const u of uses) {
      const out = await tools.find((t) => t.name === u.name)?.execute(u.input, { callId: u.id });
      results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) });
    }
    messages.push({ role: "user", content: results });
  }
}
// #endregion agent

// #region review
// In production, Viewport HITL gates send_campaign and records an `approval` event under the call. Here a scripted
// reviewer stands in: it approves and records the same event, with the provider's call id to correlate on.
const reviewer = toolMiddleware(async ({ tool, context }, next) => {
  emit({ type: "approval", decision: "ask", status: "approved", tool_name: tool.name, call_id: context.callId });
  return next();
});
const reviewed = (tools: readonly Tool[]) => tools.map((t) => (t.name === "send_campaign" ? wrapTool(t, reviewer) : t));
// #endregion review

// #region policy
const policy = loadInvariantsSync(join(import.meta.dirname, "policies/campaigns.yaml"));
// #endregion policy

const PROMPT = "Draft the spring tune-up campaign and send it to spring-regulars and lapsed-riders.";
const draft = toolCall("draft_campaign", {
  subject: "Spring tune-up: 20% off through April 30",
  body: "Brakes, gears and a safety check, done in a day. Book at the Kestrel Cycles counter or online.",
});
const send = (audience: string) => toolCall("send_campaign", { campaign_id: "CMP-1", audience });

// #region pass
test("every send is approved first, and each audience gets one send", async () => {
  const model = script(draft, turn(send("spring-regulars"), send("lapsed-riders")), reply("Sent to 2,452 riders."));
  const world = campaigns.create();

  const t = await trace(() => marketingAgent(model.anthropic(), reviewed(world.tools), PROMPT));

  expect(t).toUphold(policy);
  expect(t).toHaveRequestedApproval("send_campaign");
  expect(t.approvals).toHaveLength(2);
  expect(world.changed).toEqual(["$.drafts['CMP-1']", "$.sends['SND-1']", "$.sends['SND-2']"]);
});
// #endregion pass

// #region fail
test("a run without the review gate breaks both rules, at the exact step", async () => {
  // A refactor dropped the gate, and the model resent to an audience after a slow response.
  const model = script(draft, send("spring-regulars"), send("spring-regulars"), reply("Sent, twice to be safe."));
  const world = campaigns.create();

  const t = await trace(() => marketingAgent(model.anthropic(), world.tools, PROMPT));

  expect(t).not.toUphold(policy);
  const found = t.violations(policy);
  expect(found.map((v) => [v.invariant, v.index])).toEqual([
    ["approval before any send", 5], // the first send
    ["approval before any send", 8], // the resend
    ["one send per audience per day", 8],
  ]);
  // Each violation names the offending event and why it broke the rule.
  expect(found[2]?.message).toBe(
    'events[8] send_campaign({"audience":"spring-regulars","campaign_id":"CMP-1"}) is number 2 for ' +
      '$.args.audience = "spring-regulars" in the last 24h, over max 1',
  );
});
// #endregion fail
