import { Agent, type Model, Runner, tool } from "@openai/agents";
import { z } from "zod";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by id",
  parameters: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ({ order_id, status: "delivered", total: 42.5 }),
});

const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an order",
  parameters: z.object({ order_id: z.string(), amount: z.number() }),
  execute: async () => ({ refund_id: "R-1001" }),
});

/** A triage agent that hands off to a support agent, run with a `Runner`. */
export async function runSupport(model: Model, prompt: string): Promise<string> {
  const support = new Agent({
    name: "support",
    instructions: "Resolve order problems.",
    model,
    tools: [lookupOrder, issueRefund],
  });
  const triage = new Agent({ name: "triage", instructions: "Route to support.", model, handoffs: [support] });
  const result = await new Runner().run(triage, prompt);
  return String(result.finalOutput);
}
