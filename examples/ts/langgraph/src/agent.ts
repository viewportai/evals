import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { z } from "zod";

const lookupOrder = tool(async ({ order_id }) => JSON.stringify({ order_id, status: "delivered", total: 42.5 }), {
  name: "lookup_order",
  description: "Look up an order by id",
  schema: z.object({ order_id: z.string() }),
});

const issueRefund = tool(async () => JSON.stringify({ refund_id: "R-1001" }), {
  name: "issue_refund",
  description: "Refund an order",
  schema: z.object({ order_id: z.string(), amount: z.number() }),
});

export function supportAgent(llm: BaseChatModel) {
  const agent = createReactAgent({ llm, tools: [lookupOrder, issueRefund], name: "support" });
  return async (prompt: string): Promise<string> => {
    const { messages } = await agent.invoke({ messages: [{ role: "user", content: prompt }] });
    return String(messages.at(-1)?.content);
  };
}
