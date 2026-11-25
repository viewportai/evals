/**
 * World paths: core's JSONPath subset with a leading `$`, formatted one canonical way so both languages print the
 * same string for the same location: `.name` for identifiers, `['odd key']` otherwise (single quotes, RFC 9535
 * normalized-path escapes), `[0]` for indexes, `.*` for a wildcard in a pattern.
 */
import { compareCodePoints, type JsonPathSelector, parsePath, SpecError } from "@viewportai/core";

/** A concrete step into a JSON value: an object key or an array index. */
export type Segment = string | number;

/** A pattern step: a segment, or `*` for any key or index. */
export type PatternSegment = Segment | typeof WILDCARD;
export const WILDCARD: unique symbol = Symbol("wildcard");

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ESCAPES: Readonly<Record<string, string>> = { "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

function quoteName(s: string): string {
  let out = "";
  for (const c of s) {
    if (c === "'") out += "\\'";
    else if (c === "\\") out += "\\\\";
    else if (c in ESCAPES) out += ESCAPES[c];
    else if (c < " ") out += `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
    else out += c;
  }
  return `'${out}'`;
}

/** `["refunds", "R-1001"]` -> `$.refunds['R-1001']`. */
export function formatWorldPath(segments: readonly PatternSegment[]): string {
  let out = "$";
  for (const s of segments) {
    if (s === WILDCARD) out += ".*";
    else if (typeof s === "number") out += `[${s}]`;
    else out += IDENT.test(s) ? `.${s}` : `[${quoteName(s)}]`;
  }
  return out;
}

export type ParsedPattern = { ok: true; segments: PatternSegment[] } | { ok: false; message: string };

/**
 * Parse an authored path. `concrete` refuses wildcards (for `changed`). Negative indexes are always refused: a
 * path names a location in the end state, not a position counted from the end.
 */
export function parseWorldPath(text: string, concrete: boolean): ParsedPattern {
  let selectors: JsonPathSelector[];
  try {
    selectors = parsePath(text);
  } catch (err) {
    if (err instanceof SpecError) return { ok: false, message: err.issues[0]?.message ?? "invalid path" };
    throw err;
  }
  const segments: PatternSegment[] = [];
  for (const s of selectors) {
    if (s.kind === "wildcard") {
      if (concrete) return { ok: false, message: "wildcards are not allowed here; list concrete paths" };
      segments.push(WILDCARD);
    } else if (s.kind === "index") {
      if (s.index < 0) return { ok: false, message: "negative indexes are not allowed here" };
      segments.push(s.index);
    } else segments.push(s.name);
  }
  return { ok: true, segments };
}

/** Parse a path this module formatted (or a validated authored one). Throws on anything else. */
export function segmentsOf(text: string): Segment[] {
  const r = parseWorldPath(text, true);
  if (!r.ok) throw new Error(`invalid world path ${JSON.stringify(text)}: ${r.message}`);
  return r.segments as Segment[];
}

/** Structural order: segment by segment, indexes numerically and before names, names by code point, parents first. */
export function compareSegments(a: readonly Segment[], b: readonly Segment[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as Segment;
    const y = b[i] as Segment;
    if (typeof x === "number" && typeof y === "number") {
      if (x !== y) return x - y;
    } else if (typeof x === "number") return -1;
    else if (typeof y === "number") return 1;
    else {
      const c = compareCodePoints(x, y);
      if (c !== 0) return c;
    }
  }
  return a.length - b.length;
}

/** True when `path` is `pattern` or lies under it (a wildcard matches any one key or index). */
export function isUnder(path: readonly Segment[], pattern: readonly PatternSegment[]): boolean {
  if (path.length < pattern.length) return false;
  return pattern.every((p, i) => p === WILDCARD || p === path[i]);
}

/** True when one is at or under the other: a change at either location changes what the other names. */
export function overlaps(path: readonly Segment[], pattern: readonly PatternSegment[]): boolean {
  const n = Math.min(path.length, pattern.length);
  for (let i = 0; i < n; i++) if (pattern[i] !== WILDCARD && pattern[i] !== path[i]) return false;
  return true;
}
