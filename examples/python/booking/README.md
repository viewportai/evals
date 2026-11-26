# Booking

A detailing studio's booking agent on the Anthropic Messages API: it quotes a job, holds the slot, sends a deposit
link, confirms the booking once the deposit is captured, and texts a reminder 24 hours before the appointment. The
tools act on simulated `calendar` and `payments` worlds, and the week runs on a simulated clock, so the whole story
takes milliseconds.

- `# region world`: `calendar.extend("studio")` adds `confirm_booking` and `send_reminder`; `payments.extend("shop")`
  adds `send_deposit_link`. The deposit is the pack's `create_charge` with the idempotency key `deposit:<booking>`.
- `# region rules`: the studio's invariants: no confirmation before the deposit is paid, at most one deposit per
  booking, reminders only for confirmed bookings.
- `# region agent`: `BookingDesk` runs one tool-use loop per message (a text or a payment webhook). Confirming a
  booking starts a task that sleeps until the reminder is due; in production that is a durable timer.
- `# region test`: `async with trace(clock=clock, patch="timers")` runs the conversation, then
  `clock.run_until(...)` lets the week pass. The test checks the tool order, the invariants, the reminder's simulated
  time (Friday 09:00) and both worlds' end state. A second test shows a run that confirms before the deposit breaking
  the rule.
- `# region yaml`: the same story as one multi-episode case, `evals/booking.yaml`: `clock:` gives each run its own
  simulated clock, `input.script` sends a text, then a payment webhook (`event`), then `advance: 5d`. Events carry
  `episode_id`, so the case asserts the reminder fired in the advance episode.

No API keys: the model is a `script(...)` from `viewportai.evals.testing`.

```bash
node scripts/run-examples.mjs booking   # from the repo root, or: pytest main.py
```

TypeScript counterpart: `examples/ts/booking`.
