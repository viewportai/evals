/** Server-sent events: parse a recorded stream into events, and write events back as wire chunks. */

import type { SseEvent } from "./types.js";

/**
 * Parse an SSE body per the HTML spec's field rules. Only `event` and `data` are kept; `id`, `retry` and comments
 * are dropped. A block with neither field is skipped.
 */
export function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  let event: string | undefined;
  let data: string[] | undefined;
  const flush = (): void => {
    if (event !== undefined || data !== undefined) {
      const e: SseEvent = {};
      if (event !== undefined) e.event = event;
      if (data !== undefined) e.data = data.join("\n");
      events.push(e);
    }
    event = undefined;
    data = undefined;
  };
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") {
      data ??= [];
      data.push(value);
    }
  }
  flush();
  return events;
}

/** One SSE event as wire text, terminated by a blank line. */
export function formatSseEvent(e: SseEvent): string {
  let out = e.event !== undefined ? `event: ${e.event}\n` : "";
  if (e.data !== undefined) for (const line of e.data.split("\n")) out += `data: ${line}\n`;
  return `${out}\n`;
}
