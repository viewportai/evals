/** A small structural JSON diff for replay miss messages: `messages[3].content: "x" -> "y"`. */

import type { JsonValue } from "./key.js";
import { compareCodePoints, stableJson } from "./key.js";

/** Longest rendered value in a diff line, in code points. */
export const DIFF_VALUE_MAX = 60;
const MISSING = "(missing)";
/** Stop counting past this many differences; closeness ranking does not need more. */
const COUNT_CAP = 10_000;

export interface JsonDiff {
  /** Number of differing leaves (capped at 10,000). */
  count: number;
  /** The first `limit` differences as `path: recorded -> live`. */
  lines: string[];
}

type Segment = string | number;
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function formatPath(segments: readonly Segment[]): string {
  if (segments.length === 0) return "body";
  let out = "";
  for (const s of segments) {
    if (typeof s === "number") out += `[${s}]`;
    else if (IDENT.test(s)) out += out === "" ? s : `.${s}`;
    else out += `[${JSON.stringify(s)}]`;
  }
  return out;
}

export function formatDiffValue(v: JsonValue | undefined): string {
  if (v === undefined) return MISSING;
  const s = stableJson(v);
  const cps = Array.from(s);
  return cps.length <= DIFF_VALUE_MAX ? s : `${cps.slice(0, DIFF_VALUE_MAX - 3).join("")}...`;
}

const isObject = (v: JsonValue | undefined): v is { [key: string]: JsonValue } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Compare a recorded body with a live one. */
export function diffJson(recorded: JsonValue | undefined, live: JsonValue | undefined, limit = 5): JsonDiff {
  const result: JsonDiff = { count: 0, lines: [] };
  const report = (path: Segment[], a: JsonValue | undefined, b: JsonValue | undefined): void => {
    result.count++;
    if (result.lines.length < limit) {
      result.lines.push(`${formatPath(path)}: ${formatDiffValue(a)} -> ${formatDiffValue(b)}`);
    }
  };
  const walk = (path: Segment[], a: JsonValue | undefined, b: JsonValue | undefined): void => {
    if (result.count >= COUNT_CAP) return;
    if (isObject(a) && isObject(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(compareCodePoints);
      for (const k of keys) {
        walk([...path, k], Object.hasOwn(a, k) ? a[k] : undefined, Object.hasOwn(b, k) ? b[k] : undefined);
      }
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) walk([...path, i], a[i], b[i]);
      return;
    }
    if (a === undefined || b === undefined || stableJson(a) !== stableJson(b)) report(path, a, b);
  };
  walk([], recorded, live);
  return result;
}
