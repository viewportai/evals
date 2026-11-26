// Model swap: before moving a support agent from claude-sonnet-4-6 to the cheaper claude-haiku-4-5, run the same
// suite on both and compare pass rate, cost and latency side by side. Each case runs three times and must pass two
// of them (pass_threshold), so one lucky run does not qualify a model. Here the cheaper model refunds the whole order
// in two runs of three, so it does not qualify.
// Python counterpart: examples/python/model-swap/main.py
import type Anthropic from "@anthropic-ai/sdk";
import {
  type CaseInput,
  defineConfig,
  loadCases,
  modelsTable,
  resolveConfig,
  runCases,
  type Seed,
  WorldError,
  type WorldInstance,
} from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { type PaymentsState, payments } from "@viewportai/evals/worlds";
import { expect, test } from "vitest";

// #region world
// A shop on the payments pack: look an order up, refund part of it. Orders map to charges by idempotency key.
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
      return { order_id, items: c.description, total: c.amount, refunded: c.amount_refunded };
    },
  )
  .tool(
    "issue_refund",
    {
      description: "Refund part or all of an order. amount is in cents.",
      input_schema: {
        type: "object",
        properties: { order_id: { type: "string" }, amount: { type: "integer", minimum: 1 } },
        required: ["order_id", "amount"],
      },
    },
    (state, { order_id, amount }) => {
      const c = chargeFor(state, order_id);
      if (amount > c.amount - c.amount_refunded) throw new WorldError("invalid_argument", "more than is left");
      const id = `RE-${Object.keys(state.refunds).length + 1}`;
      state.refunds[id] = { id, charge_id: c.id, amount, reason: null };
      c.amount_refunded += amount;
      return { refund_id: id, amount };
    },
  );

export const seed: Seed<PaymentsState> = {
  customers: {
    "CU-1": {
      id: "CU-1",
      name: "Odile",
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
/** A plain tool-use loop; the model name comes from the run (`CaseInput.model`). */
export async function supportAgent(client: Anthropic, model: string, tools: WorldInstance["tools"], prompt: string) {
  const llm = wrap(client);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  const specs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  for (;;) {
    const msg = await llm.messages.create({ model, max_tokens: 1024, messages, tools: specs as Anthropic.Tool[] });
    messages.push({ role: "assistant", content: msg.content });
    const uses = msg.content.filter((b) => b.type === "tool_use");
    if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const u of uses) {
      try {
        const out = await tools.find((t) => t.name === u.name)?.execute(u.input, { callId: u.id });
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) });
      } catch (err) {
        if (!(err instanceof WorldError)) throw err;
        results.push({ type: "tool_result", tool_use_id: u.id, content: err.message, is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }
}

/**
 * What each model says, per case. In your project these are recordings of the real models (one fixture per model:
 * `<case>.<model>.fixture.json`). The cheaper model refunds the whole order in two runs of three.
 */
export function scriptedModel(model: string, caseId: string, run: number) {
  const usage = model.includes("haiku")
    ? { input_tokens: 900, output_tokens: 60 }
    : { input_tokens: 1000, output_tokens: 80 };
  if (caseId === "where-is-my-order")
    return script(toolCall("lookup_order", { order_id: "LT-4810" }), reply("Order LT-4810 shipped yesterday."), {
      model,
      usage,
    });
  const amount = model.includes("haiku") && run % 3 !== 0 ? 8600 : 5400;
  return script(
    toolCall("lookup_order", { order_id: "LT-4810" }),
    toolCall("issue_refund", { order_id: "LT-4810", amount }),
    reply(`Refund of $${amount / 100} is on its way.`),
    { model, usage },
  );
}

/** The agent the runner calls: a fresh scripted model per run, chosen by `input.model`. */
export function makeAgent() {
  const runs = new Map<string, number>();
  return async (input: CaseInput) => {
    const model = input.model ?? "claude-sonnet-4-6";
    const key = `${model}/${input.caseId}`;
    const run = (runs.get(key) ?? 0) + 1;
    runs.set(key, run);
    return supportAgent(
      scriptedModel(model, input.caseId, run).anthropic(),
      model,
      input.worlds.shop?.tools ?? [],
      input.prompt,
    );
  };
}
// #endregion agent

// #region config
// viewport.config.ts in your project: the matrix lives in `models:` (or `viewport-evals run --model a,b`).
export const config = defineConfig({
  evals: { models: ["claude-sonnet-4-6", "claude-haiku-4-5"], worlds: { shop } },
});
// #endregion config

// #region test
test("the cheaper model does not qualify: it over-refunds", async () => {
  const cases = await loadCases("evals/*.yaml", { cwd: import.meta.dirname });
  const report = await runCases(cases, {
    config: resolveConfig({ ...config.evals, agent: makeAgent() }),
    mode: "live", // the models are scripts: nothing to record
  });

  console.log(modelsTable(report.models ?? []).join("\n"));
  expect(report.models?.map((r) => [r.model, r.pass_rate])).toEqual([
    ["claude-sonnet-4-6", 1],
    ["claude-haiku-4-5", 0.5],
  ]);
  const haiku = report.verdicts.find((v) => v.model === "claude-haiku-4-5" && v.id === "partial-refund");
  expect(haiku?.status).toBe("fail");
  // Two of three runs must pass; after two failures that is out of reach, so the third run is skipped.
  expect(haiku?.passes).toBe(0);
  expect(haiku?.required).toBe(2);
  expect(report.ok).toBe(false); // in CI this run fails: do not switch yet
});

test("--model narrows the matrix, the way the CLI flag does", async () => {
  const cases = await loadCases("evals/*.yaml", { cwd: import.meta.dirname });
  const report = await runCases(cases, {
    config: resolveConfig({ ...config.evals, agent: makeAgent() }),
    mode: "live",
    models: ["claude-sonnet-4-6"], // viewport-evals run --model claude-sonnet-4-6
  });
  expect(report.ok).toBe(true);
  expect(report.verdicts.map((v) => [v.id, v.model, v.status])).toEqual([
    ["partial-refund", "claude-sonnet-4-6", "pass"],
    ["where-is-my-order", "claude-sonnet-4-6", "pass"],
  ]);
});
// #endregion test
