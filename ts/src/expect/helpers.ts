/**
 * Matcher helpers. Each returns plain matcher data (`lte(100)` is `{ lte: 100 }`), so a helper and the same object
 * written inline, or in YAML, are one document. Same names in Python (`not_`, `is_`, `any_of` there).
 */
import type { JudgeSpec, Matcher, Range } from "@viewportai/core";

type JsonType = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";

export const equals = (value: unknown): Matcher => ({ equals: value }) as Matcher;
export const lt = (n: number): Matcher => ({ lt: n });
export const lte = (n: number): Matcher => ({ lte: n });
export const gt = (n: number): Matcher => ({ gt: n });
export const gte = (n: number): Matcher => ({ gte: n });
/** Substring of a string, or some element of an array matching `m`. */
export const contains = (m: Matcher): Matcher => ({ contains: m });
export const notContains = (m: Matcher): Matcher => ({ not_contains: m });
/** Case-insensitive substring (core's pinned case folding). */
export const icontains = (s: string): Matcher => ({ icontains: s });
export const startsWith = (s: string): Matcher => ({ starts_with: s });
export const endsWith = (s: string): Matcher => ({ ends_with: s });
/** RE2 search (unanchored). Flags: `i`, `m`, `s`. */
export const regex = (pattern: string, flags?: string): Matcher =>
  (flags === undefined ? { regex: pattern } : { regex: { pattern, flags } }) as Matcher;
/** Length in code points, items or keys: a number (exactly) or `{ min, max }`. */
export const len = (range: Range): Matcher => ({ len: range }) as Matcher;
/** JSON type: `is("integer")`. */
export const is = (type: JsonType): Matcher => ({ is: type }) as Matcher;
export const exists = (present = true): Matcher => ({ exists: present });
/** Every node `path` selects matches `m`: `jsonpath("$.status", "issued")`. */
export const jsonpath = (path: string, m: Matcher): Matcher => ({ jsonpath: { [path]: m } }) as Matcher;
export const jsonSchema = (schema: Record<string, unknown>): Matcher => ({ json_schema: schema }) as Matcher;
export const anyOf = (...ms: Matcher[]): Matcher => ({ any_of: ms });
export const allOf = (...ms: Matcher[]): Matcher => ({ all_of: ms });
const not_ = (m: Matcher): Matcher => ({ not: m });

export { not_ as not };
/** An explicit partial field pattern, for fields named like operators (`type`, `len`). */
export const fields = (f: Record<string, Matcher>): Matcher => ({ fields: f }) as Matcher;
/** Graded by a judge: `judge("Apologizes and gives a refund id")`. */
export const judge = (rubric: string, options: Omit<JudgeSpec, "rubric"> = {}): Matcher =>
  ({ judge: { rubric, ...options } }) as Matcher;

/** Every helper under one namespace: `m.lte(100)`. */
export const m = {
  equals,
  lt,
  lte,
  gt,
  gte,
  contains,
  notContains,
  icontains,
  startsWith,
  endsWith,
  regex,
  len,
  is,
  exists,
  jsonpath,
  jsonSchema,
  anyOf,
  allOf,
  not: not_,
  fields,
  judge,
} as const;
