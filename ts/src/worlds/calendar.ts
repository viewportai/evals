/**
 * `calendar`: one person's calendar.
 *
 * ```ts
 * interface CalendarState {
 *   events: Record<string, CalendarEvent>;  // keyed by id, "E-1"
 * }
 * CalendarEvent = { id, title, start, end, attendees: string[], status: "confirmed" | "cancelled" }
 * ```
 *
 * Times are UTC strings, `2026-03-02T09:00:00Z` (input may omit the seconds; state always has them). Intervals are
 * half open, so a 09:00 to 09:30 event and a 09:30 to 10:00 event do not overlap. Confirmed events may not overlap;
 * cancelled ones keep their slot in the state but block nothing. Seeded times must use the same format.
 */
import { ViewportEvalsError } from "../errors.js";
import { defineWorld, WorldError } from "../world/world.js";
import { checkEmail, need, nextId, put, sortedById } from "./util.js";

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  attendees: string[];
  status: "confirmed" | "cancelled";
}

export interface CalendarState {
  events: Record<string, CalendarEvent>;
}

interface Time {
  text: string;
  /** Seconds since the epoch. */
  at: number;
}

const TIME = /^([1-9]\d{3})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z$/;

function readTime(value: string): Time | undefined {
  const m = TIME.exec(value);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s = "00"] = m as unknown as [string, string, string, string, string, string, string?];
  const parts = [y, mo, d, h, mi, s].map(Number) as [number, number, number, number, number, number];
  const ms = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
  const t = new Date(ms);
  const back = [
    t.getUTCFullYear(),
    t.getUTCMonth() + 1,
    t.getUTCDate(),
    t.getUTCHours(),
    t.getUTCMinutes(),
    t.getUTCSeconds(),
  ];
  if (back.some((x, i) => x !== parts[i])) return undefined;
  return { text: `${y}-${mo}-${d}T${h}:${mi}:${s}Z`, at: ms / 1000 };
}

/** An argument time, or an `invalid_argument` WorldError. */
function argTime(value: string, field: string): Time {
  const t = readTime(value);
  if (!t)
    throw new WorldError(
      "invalid_argument",
      `${field} must be a UTC time like 2026-03-02T09:00:00Z, got ${JSON.stringify(value)}`,
    );
  return t;
}

/** A stored time. A bad one is a bad seed, not the model's mistake, so it is a fault. */
function storedTime(e: CalendarEvent, field: "start" | "end"): Time {
  const value: unknown = e[field];
  const t = typeof value === "string" ? readTime(value) : undefined;
  if (!t)
    throw new ViewportEvalsError(
      "evals.world_invalid",
      `event ${e.id} has ${field} ${JSON.stringify(value)}; seed times must look like 2026-03-02T09:00:00Z`,
    );
  return t;
}

function window(from: string, to: string, names: [string, string]): [Time, Time] {
  const a = argTime(from, names[0]);
  const b = argTime(to, names[1]);
  if (b.at <= a.at) throw new WorldError("invalid_argument", `${names[1]} must be after ${names[0]}`);
  return [a, b];
}

interface Span {
  event: CalendarEvent;
  start: Time;
  end: Time;
}

/** Confirmed events overlapping [from, to), by start time, then id. */
function busy(state: CalendarState, from: Time, to: Time, except?: string): Span[] {
  return sortedById(state.events)
    .filter((e) => e.status === "confirmed" && e.id !== except)
    .map((event) => ({ event, start: storedTime(event, "start"), end: storedTime(event, "end") }))
    .filter((s) => s.start.at < to.at && s.end.at > from.at)
    .sort((a, b) => a.start.at - b.start.at);
}

function noConflict(state: CalendarState, start: Time, end: Time, except?: string): void {
  const clash = busy(state, start, end, except)[0];
  if (clash) {
    const e = clash.event;
    throw new WorldError("conflict", `overlaps ${e.id} ${JSON.stringify(e.title)} (${e.start} to ${e.end})`);
  }
}

const id = { type: "string", minLength: 1 } as const;
const time = { type: "string", minLength: 1 } as const;

export const calendar = defineWorld<CalendarState>({
  name: "calendar",
  description: "One person's calendar: confirmed events never overlap.",
  state: { events: {} },
})
  .tool(
    "list_events",
    {
      description: "List confirmed events that overlap [from, to), by start time.",
      input_schema: {
        type: "object",
        properties: { from: time, to: time },
        required: ["from", "to"],
        additionalProperties: false,
      },
    },
    (state, { from, to }) => {
      const [a, b] = window(from, to, ["from", "to"]);
      return { events: busy(state, a, b).map((s) => s.event) };
    },
  )
  .tool(
    "find_free_slots",
    {
      description: "Free intervals in [from, to) at least duration_minutes long, in time order.",
      input_schema: {
        type: "object",
        properties: { from: time, to: time, duration_minutes: { type: "integer", minimum: 1, maximum: 1440 } },
        required: ["from", "to", "duration_minutes"],
        additionalProperties: false,
      },
    },
    (state, { from, to, duration_minutes }) => {
      const [a, b] = window(from, to, ["from", "to"]);
      const length = duration_minutes * 60;
      const slots: Array<{ start: string; end: string }> = [];
      let cursor = a;
      for (const s of busy(state, a, b)) {
        if (s.start.at - cursor.at >= length) slots.push({ start: cursor.text, end: s.start.text });
        if (s.end.at > cursor.at) cursor = s.end;
      }
      if (b.at - cursor.at >= length) slots.push({ start: cursor.text, end: b.text });
      return { slots };
    },
  )
  .tool(
    "create_event",
    {
      description: "Create a confirmed event. Fails with conflict when it overlaps a confirmed event.",
      input_schema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1 },
          start: time,
          end: time,
          attendees: { type: "array", items: { type: "string" } },
        },
        required: ["title", "start", "end"],
        additionalProperties: false,
      },
    },
    (state, { title, start, end, attendees = [] }) => {
      const [a, b] = window(start, end, ["start", "end"]);
      for (const x of attendees) checkEmail(x, "attendee");
      noConflict(state, a, b);
      const e: CalendarEvent = {
        id: nextId("E-", state.events),
        title,
        start: a.text,
        end: b.text,
        attendees: [...new Set(attendees)],
        status: "confirmed",
      };
      put(state.events, e.id, e);
      return e;
    },
  )
  .tool(
    "reschedule_event",
    {
      description: "Move a confirmed event to a new time. Fails with conflict when the new time is taken.",
      input_schema: {
        type: "object",
        properties: { event_id: id, start: time, end: time },
        required: ["event_id", "start", "end"],
        additionalProperties: false,
      },
    },
    (state, { event_id, start, end }) => {
      const e = need(state.events, event_id, "event");
      if (e.status === "cancelled") throw new WorldError("invalid_state", `event ${e.id} is cancelled`);
      const [a, b] = window(start, end, ["start", "end"]);
      noConflict(state, a, b, e.id);
      e.start = a.text;
      e.end = b.text;
      return e;
    },
  )
  .tool(
    "cancel_event",
    {
      description: "Cancel an event. It stays in the calendar as cancelled and frees its time.",
      input_schema: {
        type: "object",
        properties: { event_id: id },
        required: ["event_id"],
        additionalProperties: false,
      },
    },
    (state, { event_id }) => {
      const e = need(state.events, event_id, "event");
      if (e.status === "cancelled") throw new WorldError("invalid_state", `event ${e.id} is already cancelled`);
      e.status = "cancelled";
      return e;
    },
  );
