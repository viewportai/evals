# Simulated clock vectors

Both `simulatedClock` (TypeScript) and `simulated_clock` (Python) must produce `expected` for every vector.

A vector starts a clock at `start` (default 2026-01-01T00:00:00.000Z) with `max_simulated` (default `30d`), then runs
`steps` in order. Each step is one of:

| Step | Does |
|---|---|
| `sleep: { id, ms, then? }` | start a task that sleeps `ms` on the clock, then records `[id, now]`; `then` (same shape) starts another sleeper from inside the woken task |
| `cancel: id` | cancel that sleeper's task (it records nothing) |
| `advance: <ms or duration>` | `await clock.advance(...)` |
| `run_until: <ISO instant>` | `await clock.run_until(...)` |
| `idle: true` | `await clock.idle()` (auto-advance until nothing waits) |
| `mark: label` | record `[label, now]` |

Output: `{ wakes: [[id, iso], ...], now: iso }`, or `{ wakes, error: code }` when a step raised a Viewport error
(`now` omitted).
