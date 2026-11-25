import { generateText, type LanguageModel, stepCountIs, tool } from "ai";
import { z } from "zod";

const tools = {
  lookup_order: tool({
    description: "Look up an order by id",
    inputSchema: z.object({ order_id: z.string() }),
    execute: async ({ order_id }) => ({ order_id, status: "delivered", total: 42.5 }),
  }),
  issue_refund: tool({
    description: "Refund an order",
    inputSchema: z.object({ order_id: z.string(), amount: z.number() }),
    execute: async () => ({ refund_id: "R-1001" }),
  }),
};

export async function supportAgent(model: LanguageModel, prompt: string): Promise<string> {
  const { text } = await generateText({ model, tools, prompt, stopWhen: stepCountIs(5) });
  return text;
}
