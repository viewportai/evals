import type Anthropic from "@anthropic-ai/sdk";
import { wrap } from "@viewportai/evals/anthropic";

const tools: Anthropic.Tool[] = [
  {
    name: "lookup_order",
    description: "Look up an order by id",
    input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
  {
    name: "issue_refund",
    description: "Refund an order",
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "number" } },
      required: ["order_id", "amount"],
    },
  },
];

const handlers: Record<string, (args: any) => unknown> = {
  lookup_order: ({ order_id }) => ({ order_id, status: "delivered", total: 42.5, damaged: true }),
  issue_refund: () => ({ refund_id: "R-1001" }),
};

/** A tool-use loop on the Messages API. `wrap` makes every model call and tool round trip visible to Viewport. */
export function supportAgent(client: Anthropic) {
  const model = wrap(client);
  return {
    async run(prompt: string): Promise<string> {
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
      for (;;) {
        const msg = await model.messages.create({ model: "claude-sonnet-4-6", max_tokens: 1024, messages, tools });
        messages.push({ role: "assistant", content: msg.content });
        const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
        if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        messages.push({
          role: "user",
          content: uses.map((u) => ({
            type: "tool_result" as const,
            tool_use_id: u.id,
            content: JSON.stringify(handlers[u.name]?.(u.input)),
          })),
        });
      }
    },
  };
}
