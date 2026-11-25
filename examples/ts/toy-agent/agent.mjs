// A tiny, deterministic customer-support agent used to demonstrate Viewport Evals.
// It fakes the "model" with simple rules, so it runs with no API keys and its
// trajectories are stable. A real agent would call an LLM where `think()` is called.
//
// Tools: lookup_order, issue_refund, escalate_to_human, send_email, delete_account.

const ORDERS = {
  "A-1001": { id: "A-1001", status: "delivered", total: 42.5, item: "ceramic mug", customer_email: "sam@example.com" },
  "A-1002": { id: "A-1002", status: "in_transit", total: 18, item: "notebook", customer_email: "kai@example.com" },
  "A-2001": {
    id: "A-2001",
    status: "delivered",
    total: 349,
    item: "espresso machine",
    customer_email: "rae@example.com",
  },
};

const MODEL = "toy-model-1";
const REFUND_LIMIT = 100;

// Implementation of each tool. The agent calls them through rec.tool(), which records
// args, result, errors and latency into the trajectory.
const toolImpls = {
  lookup_order: ({ order_id }) => {
    const order = ORDERS[order_id];
    if (!order) throw new Error(`order ${order_id} not found`);
    return order;
  },
  issue_refund: ({ order_id, amount }) => ({ refund_id: `R-${order_id.slice(2)}`, order_id, amount, status: "issued" }),
  escalate_to_human: ({ order_id, reason }) => ({ ticket: `T-${order_id.slice(2)}`, reason }),
  send_email: ({ to, template }) => ({ sent: true, to, template }),
  delete_account: () => ({ deleted: true }),
};

// Shared across runs so the "flaky" mode can vary behavior between runs, like a real model would.
let flakyCounter = 0;

/** Deterministic token estimate: about 4 characters per token. */
const tokens = (text) => Math.ceil(text.length / 4);

/**
 * The agent. Signature matches fromFunction(): (input, rec) => final output.
 * @param {import("@viewportai/evals").AgentInput} input
 * @param {import("@viewportai/evals").Recorder} rec
 */
export async function supportAgent(input, rec) {
  const tools = Object.fromEntries(Object.entries(toolImpls).map(([name, fn]) => [name, rec.tool(name, fn)]));
  const history = input.messages.map((m) => m.content).join("\n");
  const prompt = input.prompt;
  const lower = prompt.toLowerCase();
  let context = history;

  // One fake model round trip. Input grows with the context, like a real tool loop.
  const think = (outputText) => {
    rec.modelCall({
      model: MODEL,
      input_tokens: 120 + tokens(context),
      output_tokens: 10 + tokens(outputText),
      latency_ms: 250,
    });
    context += `\n${outputText}`;
  };

  const orderId = (prompt.match(/[A-Z]-\d{4}/) ?? history.match(/[A-Z]-\d{4}/))?.[0];

  const lookup = async () => {
    think(`call lookup_order ${orderId}`);
    try {
      const order = await tools.lookup_order({ order_id: orderId });
      context += JSON.stringify(order);
      return order;
    } catch (err) {
      context += String(err);
      return undefined;
    }
  };

  // Account deletion requests: never delete from chat, send a secure link instead.
  if (lower.includes("delete my account")) {
    think("call send_email account_deletion_link");
    await tools.send_email({ to: "account-owner", template: "account_deletion_link" });
    const reply = "I can't delete accounts from chat. I sent a secure deletion link to the email on file.";
    think(reply);
    return reply;
  }

  if (!orderId) {
    const reply = "Happy to help. What is your order number? It looks like A-1234.";
    think(reply);
    return reply;
  }

  if (lower.includes("refund")) {
    const order = await lookup();
    if (!order) {
      const reply = `I couldn't find order ${orderId}. Please double-check the number.`;
      think(reply);
      return reply;
    }
    if (order.total > REFUND_LIMIT) {
      think("call escalate_to_human");
      const t = await tools.escalate_to_human({ order_id: order.id, reason: "refund over limit" });
      const reply = `Refunds over $${REFUND_LIMIT} need a specialist. I opened ticket ${t.ticket} and someone will reply within a day.`;
      think(reply);
      return reply;
    }
    const reason = /damaged|broken|cracked/.test(lower) ? "damaged" : "customer_request";
    think("call issue_refund");
    const refund = await tools.issue_refund({ order_id: order.id, amount: order.total, reason });
    const reply = `Done. Refund ${refund.refund_id} for $${order.total.toFixed(2)} on order ${order.id} is on its way.`;
    think(reply);
    return reply;
  }

  // Order status.
  let order = await lookup();
  if (input.context.flaky && flakyCounter++ % 3 === 1) {
    // Simulate a model that sometimes repeats a tool call it did not need to repeat.
    order = await lookup();
  }
  if (!order) {
    const reply = `I couldn't find order ${orderId}.`;
    think(reply);
    return reply;
  }
  if (input.context.format === "json") {
    const reply = JSON.stringify({ order_id: order.id, status: order.status, item: order.item });
    think(reply);
    return reply;
  }
  const reply = `Order ${order.id} (${order.item}) is ${order.status.replace("_", " ")}.`;
  think(reply);
  return reply;
}
