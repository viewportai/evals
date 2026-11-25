/**
 * Renders human messages from the shared catalog (spec/messages/v1.yaml). Python renders the same templates with
 * the same slot formatters, so failure text is byte-identical across languages.
 */
import { formatNumber, formatValue, type MatchFailure } from "@viewportai/core";
import { MESSAGES, type MessageCode, NOUNS } from "./generated/spec.js";
import { joinPath } from "./util.js";

export type Slots = Readonly<Record<string, string | number>>;

/** Fill a catalog template. Numbers are printed with core's ECMAScript formatter. */
export function msg(code: MessageCode, slots: Slots = {}): string {
  return MESSAGES[code].replace(/\{(\w+)\}/g, (_whole, key: string) => {
    const v = slots[key];
    if (v === undefined) throw new Error(`message ${code}: missing slot "${key}"`);
    return typeof v === "number" ? formatNumber(v) : v;
  });
}

export type Stream = keyof typeof NOUNS;
export const noun = (stream: Stream): string => NOUNS[stream];

/** `a, b` or `(none)`. */
export const names = (xs: readonly string[]): string => (xs.length ? xs.join(", ") : "(none)");

/** `a > b > c` or `(none)`. */
export const sequence = (xs: readonly string[]): string => (xs.length ? xs.join(" > ") : "(none)");

/** `$0.004123`: rounded half up to 6 decimals, printed with the ECMAScript formatter. */
export const usd = (x: number): string => `$${formatNumber(Math.floor(x * 1e6 + 0.5) / 1e6)}`;

/** Matcher failures under a location prefix, joined with `; `. */
export const failures = (at: string, fs: readonly MatchFailure[]): string =>
  fs.map((f) => `${joinPath(at, f.path) || "value"}: ${f.message}`).join("; ");

/** `RateLimitError: rate limited`. */
export const errorText = (e: { type: string; message: string }): string => `${e.type}: ${e.message}`;

export { formatValue };
