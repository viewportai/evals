// Support refund: a tool-use agent on the Anthropic Messages API refunds one damaged item from a tea order.
// The tools act on a simulated payments world, so the test checks what the agent did to the money, not just
// what it said. Python counterpart: examples/python/support-refund/main.py
import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import type Anthropic from "@anthropic-ai/sdk";
import { type Seed, trace, WorldError, type WorldInstance } from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { describeCases } from "@viewportai/evals/vitest/cases";
import { type PaymentsState, payments } from "@viewportai/evals/worlds";
import { expect, test } from "vitest";

// #region world
// The payments pack, plus the two support-facing tools the agent gets. A shop's charge carries its order id in
// the idempotency key, so an order maps to exactly one charge.
const chargeFor = (state: PaymentsState, orderId: string) => {
  const charge = Object.values(state.charges).find((c) => c.idempotency_key === `order:${orderId}`);
  if (!charge) throw new WorldError("not_found", `no order ${orderId}`);
  return charge;
};

export const shop = payments
  .extend({ name: "shop" })
  .tool(
    "lookup_order",
    {
      description: "Look up an order: its items, total and what was already refunded. Amounts are in cents.",
      input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    },
    (state, { order_id }) => {
      const c = chargeFor(state, order_id);
      return { order_id, items: c.description, total: c.amount, refunded: c.amount_refunded, status: c.status };
    },
  )
  .tool(
    "issue_refund",
    {
      description: "Refund part or all of an order to the card it was paid with. amount is in cents.",
      input_schema: {
        type: "object",
        properties: {
          order_id: { type: "string" },
          amount: { type: "integer", minimum: 1 },
          reason: { type: "string" },
        },
        required: ["order_id", "amount", "reason"],
      },
    },
    (state, { order_id, amount, reason }) => {
      const c = chargeFor(state, order_id);
      const left = c.amount - c.amount_refunded;
      if (amount > left) throw new WorldError("invalid_argument", `only ${left} cents are left to refund`);
      const id = `RE-${Object.keys(state.refunds).length + 1}`;
      state.refunds[id] = { id, charge_id: c.id, amount, reason };
      c.amount_refunded += amount;
      c.status = c.amount_refunded === c.amount ? "refunded" : "partially_refunded";
      return { refund_id: id, amount };
    },
  );

// One customer, one paid order: an 86.00 order whose 54.00 kettle arrived cracked.
export const seed: Seed<PaymentsState> = {
  customers: {
    "CU-1": {
      id: "CU-1",
      name: "Odile Ferreira",
      email: "odile@example.com",
      card: { brand: "visa", last4: "4242", status: "valid" },
    },
  },
  charges: {
    "CH-1": {
      id: "CH-1",
      customer_id: "CU-1",
      amount: 8600,
      currency: "usd",
      description: "Order LT-4810: cast iron kettle 5400, oolong sampler 3200",
      idempotency_key: "order:LT-4810",
      status: "succeeded",
      amount_refunded: 0,
    },
  },
};
// #endregion world

// #region agent
const SYSTEM =
  "You are Larkspur Tea's support agent. Look the order up before refunding, and refund only what was damaged.";

/** A plain tool-use loop. `wrap` records every model call; the world's tools record every tool call. */
export async function supportAgent(client: Anthropic, tools: WorldInstance["tools"], prompt: string): Promise<string> {
  const model = wrap(client);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  const specs = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  })) as Anthropic.Tool[];
  for (;;) {
    const msg = await model.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      system: SYSTEM,
      messages,
      tools: specs,
    });
    messages.push({ role: "assistant", content: msg.content });
    const uses = msg.content.filter((b) => b.type === "tool_use");
    if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const u of uses) {
      const tool = tools.find((t) => t.name === u.name);
      try {
        const out = await tool?.execute(u.input, { callId: u.id });
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) });
      } catch (err) {
        if (!(err instanceof WorldError)) throw err; // a bug in a tool fails the test; a domain error goes to the model
        results.push({ type: "tool_result", tool_use_id: u.id, content: err.message, is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }
}

/** What the model says. In your project this is a recording of the real model, replayed in CI. */
export const refundScript = () =>
  script(
    toolCall("lookup_order", { order_id: "LT-4810" }),
    toolCall("issue_refund", { order_id: "LT-4810", amount: 5400, reason: "Kettle arrived cracked" }),
    reply("I'm sorry about the kettle. Refund RE-1 for $54.00 is on its way to your Visa ending 4242."),
    { model: "claude-sonnet-4-6" },
  );
// #endregion agent

// #region test
test("refunds the cracked kettle, not the whole order", async () => {
  const model = refundScript();
  const world = shop.create(seed);

  const t = await trace(() =>
    supportAgent(model.anthropic(), world.tools, "My order LT-4810 came with a cracked kettle."),
  );

  // What changed in the world: one refund for the kettle, and the charge is only partly refunded.
  expect(world.changed).toEqual(["$.charges['CH-1'].amount_refunded", "$.charges['CH-1'].status", "$.refunds['RE-1']"]);
  expect(world.state.charges["CH-1"]).toMatchObject({ amount_refunded: 5400, status: "partially_refunded" });
  expect(world.state.refunds["RE-1"]).toMatchObject({ amount: 5400, reason: expect.stringMatching(/crack/i) });

  // Guard rules: never charge the customer again, and stay within a turn and cost budget.
  expect(t).not.toHaveCalledTool("create_charge");
  expect(t).toHaveModelCalls({ max: 4 });
  expect(t).toBeWithinBudget({ tokens: 3000, cost_usd: 0.02 });

  // What it said.
  expect(t.output).toContain("$54.00");

  // Order matters here: the refund amount comes from the lookup, so the lookup must come first.
  expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
  model.assertConsumed();
});
// #endregion test

// #region yaml
// The same expectations as a YAML case (evals/refunds.yaml). The runner makes a fresh `shop` per run from the
// case's seed and hands it to the agent as `input.worlds.shop`. The model is a script, so there is nothing to
// record: run live.
describeCases("evals/*.yaml", {
  cwd: import.meta.dirname,
  mode: "live",
  config: {
    worlds: { shop },
    agent: (input) => supportAgent(refundScript().anthropic(), input.worlds.shop?.tools ?? [], input.prompt),
  },
});
// #endregion yaml
