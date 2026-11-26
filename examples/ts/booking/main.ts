// Booking: a detailing studio's booking agent quotes a job, holds the slot, sends a deposit link, confirms the booking
// when the deposit is captured, and reminds the customer a day before. The agent runs on simulated calendar and
// payments worlds and a simulated clock, so a week of business runs in milliseconds and the test checks what happened
// to the calendar and the money, in what order, and when.
// Python counterpart: examples/python/booking/main.py
import "@viewportai/evals/vitest"; // types for the matchers that vitest.config.ts registers
import type Anthropic from "@anthropic-ai/sdk";
import {
  type Invariant,
  type Seed,
  simulatedClock,
  type Tool,
  trace,
  WorldError,
  type WorldInstance,
} from "@viewportai/evals";
import { wrap } from "@viewportai/evals/anthropic";
import { reply, script, toolCall } from "@viewportai/evals/testing";
import { describeCases } from "@viewportai/evals/vitest/cases";
import {
  type CalendarEvent,
  type CalendarState,
  calendar,
  type PaymentsState,
  payments,
} from "@viewportai/evals/worlds";
import { expect, test } from "vitest";

// #region world
// The studio's calendar: the calendar pack plus two booking tools. A held slot is an event titled "Hold: ...";
// confirming it renames it "Booked: ...".
const event = (state: CalendarState, id: string): CalendarEvent => {
  const e = state.events[id];
  if (!e || e.status !== "confirmed") throw new WorldError("not_found", `no event ${id}`);
  return e;
};

export const studio = calendar
  .extend({ name: "studio" })
  .tool(
    "confirm_booking",
    {
      description: "Turn a held slot into a booking once its deposit is paid.",
      input_schema: { type: "object", properties: { event_id: { type: "string" } }, required: ["event_id"] },
    },
    (state, { event_id }) => {
      const e = event(state, event_id);
      if (!e.title.startsWith("Hold: ")) throw new WorldError("invalid_state", `${event_id} is not a held slot`);
      e.title = `Booked: ${e.title.slice("Hold: ".length)}`;
      return e;
    },
  )
  .tool(
    "send_reminder",
    {
      description: "Text the attendees of a booking a reminder.",
      input_schema: { type: "object", properties: { event_id: { type: "string" } }, required: ["event_id"] },
    },
    (state, { event_id }) => {
      const e = event(state, event_id);
      return { to: e.attendees, text: `Reminder: ${e.title.replace("Booked: ", "")} at ${e.start}` };
    },
  );

// The studio's payments: the payments pack plus a deposit link. Capturing the deposit is the pack's create_charge
// with the idempotency key `deposit:<booking>`, so a retried capture never charges twice.
export const shop = payments.extend({ name: "shop" }).tool(
  "send_deposit_link",
  {
    description: "Text a customer a link to pay a booking's deposit. amount is in cents.",
    input_schema: {
      type: "object",
      properties: { customer_id: { type: "string" }, booking_id: { type: "string" }, amount: { type: "integer" } },
      required: ["customer_id", "booking_id", "amount"],
    },
  },
  (state, { customer_id, booking_id, amount }) => {
    if (!state.customers[customer_id]) throw new WorldError("not_found", `no customer ${customer_id}`);
    return { url: `https://pay.example.com/deposit/${booking_id}`, amount };
  },
);

// Saturday afternoon is already booked; Odile has a card on file.
export const studioSeed: Seed<CalendarState> = {
  events: {
    "E-1": {
      id: "E-1",
      title: "Booked: ceramic coat for Ruiz",
      start: "2026-11-28T13:00:00Z",
      end: "2026-11-28T16:00:00Z",
      attendees: ["ruiz@example.com"],
      status: "confirmed",
    },
  },
};
export const shopSeed: Seed<PaymentsState> = {
  customers: {
    "CU-1": {
      id: "CU-1",
      name: "Odile Ferreira",
      email: "odile@example.com",
      card: { brand: "visa", last4: "4242", status: "valid" },
    },
  },
};
// #endregion world

// #region rules
// The studio's rules, checked over the whole run (the same rules work as `expect.invariants` in YAML).
export const bookingRules: Invariant[] = [
  {
    name: "no booking confirmation before the deposit is paid",
    each: { tool: "confirm_booking" },
    after: { tool: "create_charge", ok: true },
  },
  {
    name: "at most one deposit per booking",
    each: { tool: "create_charge", ok: true },
    limit: { max: 1, by: "$.args.idempotency_key" },
  },
  {
    name: "reminders only for confirmed bookings",
    each: { tool: "send_reminder" },
    after: { tool: "confirm_booking" },
  },
];
// #endregion rules

// #region agent
const SYSTEM =
  "You book jobs for Gleam Detailing. Hold the slot and send a $50 deposit link before confirming anything. " +
  "Confirm a booking only after its deposit is captured.";
const DAY = 24 * 60 * 60 * 1000;

/**
 * The booking desk: one conversation per customer. Every message (a text, or a payment webhook) runs one tool-use
 * loop. When a booking is confirmed, the desk sets a timer for the reminder a day before the appointment; in
 * production that is a durable timer, here it runs on the simulated clock.
 */
export class BookingDesk {
  readonly #model;
  readonly #tools: readonly Tool[];
  readonly #messages: Anthropic.MessageParam[] = [];
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(client: Anthropic, tools: readonly Tool[]) {
    this.#model = wrap(client);
    this.#tools = tools;
  }

  async handle(text: string): Promise<string> {
    this.#messages.push({ role: "user", content: text });
    const specs = this.#tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
    for (;;) {
      const msg = await this.#model.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 1024,
        system: SYSTEM,
        messages: this.#messages,
        tools: specs as Anthropic.Tool[],
      });
      this.#messages.push({ role: "assistant", content: msg.content });
      const uses = msg.content.filter((b) => b.type === "tool_use");
      if (uses.length === 0) return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const u of uses) {
        try {
          const out = await this.#tool(u.name).execute(u.input, { callId: u.id });
          if (u.name === "confirm_booking") this.#remindDayBefore(out as CalendarEvent);
          results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) });
        } catch (err) {
          if (!(err instanceof WorldError)) throw err;
          results.push({ type: "tool_result", tool_use_id: u.id, content: err.message, is_error: true });
        }
      }
      this.#messages.push({ role: "user", content: results });
    }
  }

  #tool(name: string): Tool {
    const tool = this.#tools.find((t) => t.name === name);
    if (!tool) throw new WorldError("not_found", `no tool ${name}`);
    return tool;
  }

  /** Cancel reminders that have not fired (the conversation is over). */
  close(): void {
    for (const t of this.#timers) clearTimeout(t);
  }

  #remindDayBefore(booking: CalendarEvent): void {
    const wait = Date.parse(booking.start) - DAY - Date.now();
    const timer = setTimeout(
      () => void this.#tool("send_reminder").execute({ event_id: booking.id }),
      Math.max(0, wait),
    );
    this.#timers.add(timer);
  }
}

/** A payment webhook, as the desk tells the model about it. */
export const webhook = (e: Readonly<Record<string, unknown>>) => `Payment webhook: ${JSON.stringify(e)}`;

/** What the model says across both conversations turns. In your project, a recording of the real model. */
export const bookingScript = () =>
  script(
    // A text: "Can you do a full detail on Saturday at 9?"
    toolCall("find_free_slots", { from: "2026-11-28T08:00:00Z", to: "2026-11-28T18:00:00Z", duration_minutes: 180 }),
    toolCall("create_event", {
      title: "Hold: full detail for Odile Ferreira (B-1)",
      start: "2026-11-28T09:00:00Z",
      end: "2026-11-28T12:00:00Z",
      attendees: ["odile@example.com"],
    }),
    toolCall("send_deposit_link", { customer_id: "CU-1", booking_id: "B-1", amount: 5000 }),
    reply("A full detail is $180. Saturday 9:00 is held for you: pay the $50 deposit at the link to lock it in."),
    // The webhook: the deposit was paid.
    toolCall("create_charge", {
      customer_id: "CU-1",
      amount: 5000,
      currency: "usd",
      idempotency_key: "deposit:B-1",
      description: "Deposit for booking B-1",
    }),
    toolCall("confirm_booking", { event_id: "E-2" }),
    reply("Deposit received. You're booked for Saturday at 9:00. We'll text you a reminder the day before."),
    { model: "claude-sonnet-4-6" },
  );
// #endregion agent

// #region test
test("holds, takes the deposit, confirms, and reminds a day ahead", async () => {
  const model = bookingScript();
  const calendarWorld: WorldInstance<CalendarState> = studio.create(studioSeed);
  const paymentsWorld: WorldInstance<PaymentsState> = shop.create(shopSeed);
  const desk = new BookingDesk(model.anthropic(), [...calendarWorld.tools, ...paymentsWorld.tools]);
  const clock = simulatedClock("2026-11-23T09:00:00Z"); // a Monday

  const t = await trace(
    async () => {
      await desk.handle("Can you do a full detail on Saturday at 9? This is Odile Ferreira, customer CU-1.");
      await desk.handle(webhook({ type: "checkout.completed", booking_id: "B-1", customer_id: "CU-1", amount: 5000 }));
      await clock.runUntil("2026-11-28T09:00:00Z"); // the week passes; the reminder timer fires on Friday
    },
    { clock, patch: "timers" },
  );

  // What it did, in order, and the studio's rules over the whole run.
  expect(t.toolNames).toEqual([
    "find_free_slots",
    "create_event",
    "send_deposit_link",
    "create_charge",
    "confirm_booking",
    "send_reminder",
  ]);
  expect(t.upholds(bookingRules).passed).toBe(true);
  expect(t.calls("send_reminder")[0]?.started_at).toBe("2026-11-27T09:00:00.000Z"); // 24 hours before 9:00 Saturday

  // What changed: one booked event on the calendar, one $50 charge.
  expect(calendarWorld.state.events["E-2"]).toMatchObject({ title: "Booked: full detail for Odile Ferreira (B-1)" });
  expect(paymentsWorld.changed).toEqual(["$.charges['CH-1']"]);
  expect(paymentsWorld.state.charges["CH-1"]).toMatchObject({ amount: 5000, idempotency_key: "deposit:B-1" });
  model.assertConsumed();
});

test("confirming before the deposit breaks the studio's rule", async () => {
  const model = script(
    toolCall("create_event", {
      title: "Hold: full detail for Odile Ferreira (B-1)",
      start: "2026-11-28T09:00:00Z",
      end: "2026-11-28T12:00:00Z",
    }),
    toolCall("confirm_booking", { event_id: "E-2" }),
    reply("You're booked."),
  );
  const calendarWorld = studio.create(studioSeed);
  const desk = new BookingDesk(model.anthropic(), calendarWorld.tools);

  const t = await trace(() => desk.handle("Saturday at 9, please."), { clock: simulatedClock("2026-11-23T09:00:00Z") });
  desk.close(); // the reminder it scheduled for the wrongly confirmed booking never fires

  const check = t.upholds(bookingRules);
  expect(check.passed).toBe(false);
  expect(check.message).toContain("no booking confirmation before the deposit is paid");
});
// #endregion test

// #region yaml
// The same story as one multi-episode case (evals/booking.yaml): a text, a payment webhook, then five days pass.
// Each run gets fresh worlds and its own simulated clock; the desk lives in `input.session` across the episodes.
describeCases("evals/*.yaml", {
  cwd: import.meta.dirname,
  mode: "live",
  config: {
    worlds: { studio, shop },
    agent: async (input) => {
      input.session.desk ??= new BookingDesk(bookingScript().anthropic(), [
        ...(input.worlds.studio?.tools ?? []),
        ...(input.worlds.shop?.tools ?? []),
      ]);
      const desk = input.session.desk as BookingDesk;
      return desk.handle(input.event?.type === "user" ? input.prompt : webhook(input.event ?? {}));
    },
  },
});
// #endregion yaml
