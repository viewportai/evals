import { reply, script, toolCall } from "@viewportai/evals/testing";

/** The model's side of "my order arrived damaged": look it up, refund it, tell the customer. */
export const refundScript = () =>
  script(
    toolCall("lookup_order", { order_id: "A-1001" }),
    toolCall("issue_refund", { order_id: "A-1001", amount: 42.5 }),
    reply("I'm sorry about that. Your refund R-1001 for $42.50 is on its way."),
    { model: "claude-sonnet-4-6" },
  );
