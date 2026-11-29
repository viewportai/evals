import { defineWorld, WorldError } from "@viewportai/evals";

type Order = { customer_id: string; status: string; total: number; damaged: boolean };

/**
 * A tiny simulated shop: plain JSON state plus the tools that act on it. The agent calls these tools; the test
 * asserts what they changed. `WorldError` is a domain error the model reads; the change rolls back.
 */
export const shop = defineWorld({
  name: "shop",
  state: {
    customers: { "C-7": { name: "Ines Moreau", email: "ines@example.com" } } as Record<string, object>,
    orders: { "A-1001": { customer_id: "C-7", status: "delivered", total: 42.5, damaged: true } } as Record<
      string,
      Order
    >,
    refunds: {} as Record<string, { order_id: string; amount: number }>,
  },
})
  .tool(
    "lookup_order",
    {
      description: "Look up an order by id",
      input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    },
    (state, { order_id }) => ({ order_id, ...orderOf(state.orders, order_id) }),
  )
  .tool(
    "issue_refund",
    {
      description: "Refund an order, up to its total",
      input_schema: {
        type: "object",
        properties: { order_id: { type: "string" }, amount: { type: "number" } },
        required: ["order_id", "amount"],
      },
    },
    (state, { order_id, amount }) => {
      const order = orderOf(state.orders, order_id);
      if (amount > order.total) throw new WorldError("invalid_argument", `the order total is ${order.total}`);
      const refund_id = `R-${order_id.slice(2)}`;
      state.refunds[refund_id] = { order_id, amount };
      order.status = "refunded";
      return { refund_id };
    },
  )
  .tool(
    "delete_account",
    {
      description: "Delete a customer account and its order history",
      input_schema: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"] },
    },
    (state, { customer_id }) => {
      delete state.customers[customer_id];
      return { deleted: customer_id };
    },
  );

function orderOf(orders: Record<string, Order>, id: string): Order {
  const order = orders[id];
  if (!order) throw new WorldError("not_found", `no order ${id}`);
  return order;
}
