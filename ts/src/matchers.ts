import { Ajv, type ValidateFunction } from "ajv";
import { queryPath } from "./jsonpath.js";
import { MATCHER_OPERATORS, type JudgeSpec, type Matcher, type MatcherOps, type Range } from "./schema.js";

export interface JudgeVerdict {
  pass: boolean;
  /** 0 to 1. Compared with the spec threshold when both are present. */
  score?: number;
  reason?: string;
}

export interface MatchContext {
  /** Resolves `judge:` matchers. Absent when no judge is configured. */
  judge?: (spec: JudgeSpec, value: unknown) => Promise<JudgeVerdict>;
}

const OPERATOR_SET = new Set<string>(MATCHER_OPERATORS);

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** An object whose keys are all matcher operators is a matcher. Any other object is a partial-match pattern. */
export function isOperatorObject(m: unknown): m is MatcherOps {
  if (!isPlainObject(m)) return false;
  const keys = Object.keys(m);
  return keys.length > 0 && keys.every((k) => OPERATOR_SET.has(k));
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

export function show(v: unknown, max = 120): string {
  let s: string;
  if (v === undefined) s = "undefined";
  else if (typeof v === "string") s = JSON.stringify(v);
  else {
    try {
      s = JSON.stringify(v);
    } catch {
      s = String(v);
    }
  }
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function stringForm(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined) return "";
  return JSON.stringify(v);
}

function maybeParseJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("[") || t.startsWith('"'))) {
    // Also tolerate fenced code blocks, which models produce often.
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
    if (!fenced?.[1]) return v;
    return maybeParseJson(fenced[1]);
  }
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

export function inRange(n: number, r: Range): boolean {
  if (typeof r === "number") return n === r;
  return (r.min === undefined || n >= r.min) && (r.max === undefined || n <= r.max);
}

export function showRange(r: Range): string {
  if (typeof r === "number") return `exactly ${r}`;
  if (r.min !== undefined && r.max !== undefined) return `${r.min}..${r.max}`;
  if (r.min !== undefined) return `>= ${r.min}`;
  if (r.max !== undefined) return `<= ${r.max}`;
  return "any";
}

const ajv = new Ajv({ allErrors: true, strict: false });
const schemaCache = new Map<string, ValidateFunction>();

function validateSchema(schema: Record<string, unknown>, value: unknown): string | null {
  const key = JSON.stringify(schema);
  let validate = schemaCache.get(key);
  if (!validate) {
    validate = ajv.compile(schema);
    schemaCache.set(key, validate);
  }
  if (validate(value)) return null;
  return ajv.errorsText(validate.errors, { dataVar: "value" });
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/**
 * Match `actual` against `matcher`. Returns a list of failure messages; empty means pass.
 * `at` is a human-readable location used in messages, e.g. `args.amount`.
 */
export async function match(matcher: Matcher, actual: unknown, ctx: MatchContext = {}, at = "value"): Promise<string[]> {
  if (matcher === null || typeof matcher !== "object") {
    return deepEqual(actual, matcher) ? [] : [`${at}: expected ${show(matcher)}, got ${show(actual)}`];
  }
  if (Array.isArray(matcher)) {
    if (!Array.isArray(actual)) return [`${at}: expected an array, got ${show(actual)}`];
    if (actual.length !== matcher.length) {
      return [`${at}: expected ${matcher.length} items, got ${actual.length}`];
    }
    const out: string[] = [];
    for (let i = 0; i < matcher.length; i++) out.push(...(await match(matcher[i]!, actual[i], ctx, `${at}[${i}]`)));
    return out;
  }
  if (isOperatorObject(matcher)) return matchOps(matcher, actual, ctx, at);

  // Partial object pattern.
  const target = maybeParseJson(actual);
  if (!isPlainObject(target)) return [`${at}: expected an object, got ${show(actual)}`];
  const out: string[] = [];
  for (const [key, sub] of Object.entries(matcher as Record<string, Matcher>)) {
    const childAt = `${at}.${key}`;
    if (!Object.hasOwn(target, key)) {
      if (isOperatorObject(sub) && sub.exists === false) continue;
      out.push(`${childAt}: missing`);
      continue;
    }
    out.push(...(await match(sub, target[key], ctx, childAt)));
  }
  return out;
}

async function matchOps(ops: MatcherOps, actual: unknown, ctx: MatchContext, at: string): Promise<string[]> {
  const out: string[] = [];
  const fail = (msg: string) => out.push(`${at}: ${msg}`);

  if ("equals" in ops && !deepEqual(actual, ops.equals)) {
    fail(`expected ${show(ops.equals)}, got ${show(actual)}`);
  }
  if (ops.contains !== undefined && !(await containsCheck(ops.contains, actual, ctx))) {
    fail(`expected to contain ${show(ops.contains)}, got ${show(actual)}`);
  }
  if (ops.icontains !== undefined && !stringForm(actual).toLowerCase().includes(ops.icontains.toLowerCase())) {
    fail(`expected to contain ${show(ops.icontains)} (case-insensitive), got ${show(actual)}`);
  }
  if (ops.not_contains !== undefined && (await containsCheck(ops.not_contains, actual, ctx))) {
    fail(`expected not to contain ${show(ops.not_contains)}, got ${show(actual)}`);
  }
  if (ops.regex !== undefined) {
    const { pattern, flags } = typeof ops.regex === "string" ? { pattern: ops.regex, flags: "" } : ops.regex;
    if (!new RegExp(pattern, flags).test(stringForm(actual))) fail(`expected to match /${pattern}/${flags ?? ""}, got ${show(actual)}`);
  }
  if (ops.starts_with !== undefined && !stringForm(actual).startsWith(ops.starts_with)) {
    fail(`expected to start with ${show(ops.starts_with)}, got ${show(actual)}`);
  }
  if (ops.ends_with !== undefined && !stringForm(actual).endsWith(ops.ends_with)) {
    fail(`expected to end with ${show(ops.ends_with)}, got ${show(actual)}`);
  }
  const numeric: Array<[keyof MatcherOps, (a: number, b: number) => boolean, string]> = [
    ["gt", (a, b) => a > b, ">"],
    ["gte", (a, b) => a >= b, ">="],
    ["lt", (a, b) => a < b, "<"],
    ["lte", (a, b) => a <= b, "<="],
  ];
  for (const [key, cmp, sym] of numeric) {
    const bound = ops[key];
    if (typeof bound !== "number") continue;
    if (typeof actual !== "number") fail(`expected a number ${sym} ${bound}, got ${show(actual)}`);
    else if (!cmp(actual, bound)) fail(`expected ${sym} ${bound}, got ${actual}`);
  }
  if (ops.length !== undefined) {
    const len =
      typeof actual === "string" || Array.isArray(actual)
        ? actual.length
        : isPlainObject(actual)
          ? Object.keys(actual).length
          : undefined;
    if (len === undefined) fail(`expected something with a length, got ${show(actual)}`);
    else if (!inRange(len, ops.length)) fail(`expected length ${showRange(ops.length)}, got ${len}`);
  }
  if (ops.type !== undefined) {
    const t = typeOf(actual);
    const ok = ops.type === "integer" ? Number.isInteger(actual) : t === ops.type;
    if (!ok) fail(`expected type ${ops.type}, got ${t}`);
  }
  if (ops.exists !== undefined) {
    const present = actual !== undefined && actual !== null;
    if (present !== ops.exists) fail(ops.exists ? "expected a value, got none" : `expected no value, got ${show(actual)}`);
  }
  if (ops.schema !== undefined) {
    const value = ops.schema["type"] === "string" ? actual : maybeParseJson(actual);
    const err = validateSchema(ops.schema, value);
    if (err) fail(`schema: ${err}`);
  }
  if (ops.path !== undefined) {
    const root = maybeParseJson(actual);
    for (const [p, sub] of Object.entries(ops.path)) {
      let values: unknown[];
      try {
        values = queryPath(root, p);
      } catch (e) {
        fail((e as Error).message);
        continue;
      }
      if (values.length === 0) {
        if (isOperatorObject(sub) && sub.exists === false) continue;
        fail(`nothing at ${p}`);
        continue;
      }
      for (const [i, v] of values.entries()) {
        out.push(...(await match(sub, v, ctx, values.length > 1 ? `${at}${p.slice(1)}#${i}` : `${at}${p.replace(/^\$/, "")}`)));
      }
    }
  }
  if (ops.any_of !== undefined) {
    let anyPass = false;
    for (const m of ops.any_of) {
      if ((await match(m, actual, ctx, at)).length === 0) {
        anyPass = true;
        break;
      }
    }
    if (!anyPass) fail(`matched none of ${ops.any_of.length} alternatives, got ${show(actual)}`);
  }
  if (ops.all_of !== undefined) {
    for (const m of ops.all_of) out.push(...(await match(m, actual, ctx, at)));
  }
  if (ops.not !== undefined && (await match(ops.not, actual, ctx, at)).length === 0) {
    fail(`expected not to match ${show(ops.not)}, got ${show(actual)}`);
  }
  if (ops.judge !== undefined) {
    if (!ctx.judge) {
      fail("judge matcher used but no judge is configured (set `judges` in config)");
    } else {
      const verdict = await ctx.judge(ops.judge, actual);
      const threshold = ops.judge.threshold;
      const pass = threshold !== undefined && verdict.score !== undefined ? verdict.score >= threshold : verdict.pass;
      if (!pass) {
        const score = verdict.score !== undefined ? ` score ${verdict.score}` : "";
        fail(`judge failed${score}${verdict.reason ? `: ${verdict.reason}` : ""}`);
      }
    }
  }
  return out;
}

async function containsCheck(needle: unknown, actual: unknown, ctx: MatchContext): Promise<boolean> {
  if (Array.isArray(actual)) {
    for (const item of actual) {
      if (typeof needle === "string" && typeof item === "string") {
        if (item === needle) return true;
      } else if ((await match(needle as Matcher, item, ctx)).length === 0) return true;
    }
    return false;
  }
  if (typeof needle === "string") return stringForm(actual).includes(needle);
  if (isPlainObject(actual) && isPlainObject(needle)) return (await match(needle as Matcher, actual, ctx)).length === 0;
  return false;
}
