/**
 * Strict validation of case documents with precise, identical-in-both-languages issues. Mirrors
 * spec/schemas/evals/case/v1.json (a test keeps them in sync) but produces better messages: did-you-mean on
 * unknown keys (including near-miss siblings like `called` vs `calls`), hints for common misreadings, and matcher
 * issues straight from core's compiler.
 *
 * Issue paths use core's notation (`expect.tools.calls[0].args`). Checks run in document order, depth first.
 */
import { compileMatcher, jsonType, SpecError, type SpecIssue } from "@viewportai/core";
import { didYouMean, isPlainObject, joinPath, rangeIssues } from "../util.js";

type Check = (value: unknown, at: string, out: SpecIssue[]) => void;

const issue = (out: SpecIssue[], path: string, code: string, message: string, suggestion?: string): void => {
  out.push(suggestion === undefined ? { path, code, message } : { path, code, message, suggestion });
};

const typeName = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : jsonType(v));

function expectType(v: unknown, at: string, out: SpecIssue[], ...types: string[]): boolean {
  const t = typeName(v);
  const ok = types.some((want) => want === t || (want === "integer" && t === "number" && Number.isInteger(v)));
  if (!ok) issue(out, at, "type", `expected ${types.join(" or ")}, got ${t}`);
  return ok;
}

const key = (at: string, k: string): string =>
  joinPath(at, /^[A-Za-z_$][\w$]*$/.test(k) ? k : `[${JSON.stringify(k)}]`);
const idx = (at: string, i: number): string => `${at}[${i}]`;

// ---------------------------------------------------------------- primitives

const str =
  (minLength = 0): Check =>
  (v, at, out) => {
    if (expectType(v, at, out, "string") && (v as string).length < minLength)
      issue(out, at, "min_length", "must not be empty");
  };
const bool: Check = (v, at, out) => void expectType(v, at, out, "boolean");
const int =
  (min: number): Check =>
  (v, at, out) => {
    if (expectType(v, at, out, "integer") && (v as number) < min) issue(out, at, "minimum", `expected >= ${min}`);
  };
const nonNegative: Check = (v, at, out) => {
  if (expectType(v, at, out, "number") && (v as number) < 0) issue(out, at, "minimum", "expected >= 0");
};
const boolOrString: Check = (v, at, out) => void expectType(v, at, out, "boolean", "string");
const anyObject: Check = (v, at, out) => void expectType(v, at, out, "object");
const enumOf =
  (...values: string[]): Check =>
  (v, at, out) => {
    if (expectType(v, at, out, "string") && !values.includes(v as string)) {
      issue(out, at, "enum", `expected one of ${values.join(", ")}`, didYouMean(v as string, values));
    }
  };
const arrayOf =
  (item: Check, minItems = 0): Check =>
  (v, at, out) => {
    if (!expectType(v, at, out, "array")) return;
    const xs = v as unknown[];
    if (xs.length < minItems)
      issue(out, at, "min_items", `expected at least ${minItems} item${minItems === 1 ? "" : "s"}`);
    for (const [i, x] of xs.entries()) item(x, idx(at, i), out);
  };
const mapOf =
  (item: Check): Check =>
  (v, at, out) => {
    if (!expectType(v, at, out, "object")) return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) item(x, key(at, k), out);
  };
const names = arrayOf(str(1));

const range: Check = (v, at, out) => {
  for (const i of rangeIssues(v, (seg) => (seg === undefined ? at : joinPath(at, seg)))) out.push(i);
};

const matcher: Check = (v, at, out) => {
  try {
    compileMatcher(v, { at });
  } catch (err) {
    if (err instanceof SpecError) out.push(...err.issues);
    else throw err;
  }
};

/** Placeholder `~` (null) or the given check. */
const orPlaceholder =
  (check: Check): Check =>
  (v, at, out) => {
    if (v !== null) check(v, at, out);
  };

interface ObjectSpec {
  props: Record<string, Check>;
  required?: string[];
  /** Mutually exclusive key pairs. */
  exclusive?: Array<[string, string]>;
  /** Extra near-miss hints: authored key -> suggested key, beyond edit distance. */
  hints?: Record<string, string>;
  minProperties?: number;
}

const object =
  (spec: ObjectSpec): Check =>
  (v, at, out) => {
    if (!expectType(v, at, out, "object")) return;
    const o = v as Record<string, unknown>;
    const allowed = Object.keys(spec.props);
    for (const [k, x] of Object.entries(o)) {
      const check = spec.props[k];
      if (check) check(x, key(at, k), out);
      else issue(out, key(at, k), "unknown_key", "unknown key", spec.hints?.[k] ?? didYouMean(k, allowed));
    }
    for (const r of spec.required ?? [])
      if (!(r in o)) issue(out, key(at, r), "required", `missing required key "${r}"`);
    for (const [a, b] of spec.exclusive ?? []) {
      if (a in o && b in o) issue(out, key(at, b), "exclusive", `${a} and ${b} cannot be used together`);
    }
    if (spec.minProperties !== undefined && Object.keys(o).length < spec.minProperties) {
      issue(out, at, "min_properties", "must not be empty");
    }
  };

/** A list (shorthand for `called`) or the full object. */
const listOr =
  (full: Check): Check =>
  (v, at, out) => {
    if (Array.isArray(v)) names(v, at, out);
    else if (expectType(v, at, out, "array", "object")) full(v, at, out);
  };

// ---------------------------------------------------------------- expect

const sequenceProps = (): Record<string, Check> => ({
  called: names,
  not_called: names,
  in_order: names,
  exactly: orPlaceholder(names),
  unordered: names,
  only: names,
  first: str(1),
  last: str(1),
  count: range,
  counts: mapOf(range),
});
const SEQUENCE_HINTS = { calls: "called", call: "called", not_call: "not_called" };

const errorExpect: Check = (v, at, out) => {
  if (typeof v === "boolean") return;
  if (!expectType(v, at, out, "boolean", "object")) return;
  object({ props: { type: matcher, message: matcher }, minProperties: 1 })(v, at, out);
};

const which: Check = (v, at, out) => {
  if (typeof v === "string") enumOf("any", "all", "first", "last")(v, at, out);
  else if (expectType(v, at, out, "string", "integer") && (v as number) < 1) issue(out, at, "minimum", "expected >= 1");
};

const toolCall = object({
  props: { tool_name: str(1), args: matcher, result: matcher, error: errorExpect, which, count: range, agent: str(1) },
  required: ["tool_name"],
  hints: { name: "tool_name", tool: "tool_name", match: "which", nth: "which", with: "args" },
});

const modelCalls: Check = (v, at, out) => {
  if (v === null) return;
  range(v, at, out);
};

const budget = object({
  props: Object.fromEntries(
    ["tokens", "input_tokens", "output_tokens", "cost_usd", "latency_ms"].map((k) => [k, orPlaceholder(nonNegative)]),
  ),
});

const output: Check = (v, at, out) => {
  if (Array.isArray(v)) for (const [i, m] of v.entries()) matcher(m, idx(at, i), out);
  else matcher(v, at, out);
};

const useItem: Check = (v, at, out) => {
  if (typeof v === "string") return str(1)(v, at, out);
  if (!expectType(v, at, out, "string", "object")) return;
  if (Object.keys(v as object).length !== 1) issue(out, at, "use_item", "expected a plugin name or { name: options }");
};

const eventExpect = object({
  props: { type: str(1), where: matcher, count: range },
  required: ["type"],
  hints: { match: "where" },
});

// `within` refers back to Expect, so the expect check is built lazily.
const expectCheck: Check = (v, at, out) => EXPECT(v, at, out);
const EXPECT: Check = object({
  props: {
    tools: listOr(
      object({
        props: { ...sequenceProps(), no_errors: bool, calls: arrayOf(toolCall) },
        hints: { ...SEQUENCE_HINTS, calls: "calls", order: "in_order" },
      }),
    ),
    model_calls: modelCalls,
    budget,
    output,
    error: errorExpect,
    approvals: listOr(
      object({
        props: {
          ...sequenceProps(),
          status: mapOf(enumOf("pending", "approved", "denied", "expired", "cancelled")),
          before_side_effect: bool,
        },
        hints: { requested: "called", not_requested: "not_called" },
      }),
    ),
    skills: listOr(
      object({
        props: { ...sequenceProps(), tokens: nonNegative },
        hints: { loaded: "called", not_loaded: "not_called" },
      }),
    ),
    agents: listOr(object({ props: { ...sequenceProps(), within: mapOf(expectCheck) }, hints: SEQUENCE_HINTS })),
    handoffs: listOr(object({ props: sequenceProps(), hints: SEQUENCE_HINTS })),
    events: arrayOf(eventExpect),
    use: arrayOf(useItem),
  },
  hints: { custom: "use", tool: "tools", model_call: "model_calls", round_trips: "model_calls", budgets: "budget" },
});

// ---------------------------------------------------------------- case and suite

const message = object({
  props: { role: enumOf("system", "user", "assistant"), content: str() },
  required: ["role", "content"],
});
const inputObject = object({
  props: { prompt: str(), turns: arrayOf(str(), 1), messages: arrayOf(message), context: anyObject },
  exclusive: [["prompt", "turns"]],
});
const input: Check = (v, at, out) => {
  if (typeof v === "string") return;
  if (expectType(v, at, out, "string", "object")) inputObject(v, at, out);
};

const passThreshold: Check = (v, at, out) => {
  if (!expectType(v, at, out, "number")) return;
  const n = v as number;
  if (n <= 0 || n > 1) {
    issue(
      out,
      at,
      "range",
      "expected a fraction in (0, 1]; for a count of runs use min_passes",
      n >= 1 && Number.isInteger(n) ? "min_passes" : undefined,
    );
  }
};

const optionProps = (): Record<string, Check> => ({
  tags: names,
  agent: str(1),
  skip: boolOrString,
  xfail: boolOrString,
  runs: int(1),
  pass_threshold: passThreshold,
  min_passes: int(1),
  parallel_runs: bool,
  retries: int(0),
  timeout_ms: int(1),
  allow_empty: bool,
});
const CASE_HINTS = {
  expected: "expect",
  expectations: "expect",
  prompt: "input",
  repeat: "runs",
  threshold: "pass_threshold",
};
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const caseId: Check = (v, at, out) => {
  if (expectType(v, at, out, "string") && !ID_PATTERN.test(v as string)) {
    issue(out, at, "pattern", "use letters, digits, dot, dash and underscore, starting with a letter or digit");
  }
};

const caseProps = (): Record<string, Check> => ({
  $schema: str(),
  id: caseId,
  description: str(),
  ...optionProps(),
  input,
  fixture: str(1),
  expect: expectCheck,
});
const EXCLUSIVE: Array<[string, string]> = [["pass_threshold", "min_passes"]];

const CASE = object({ props: caseProps(), required: ["input"], exclusive: EXCLUSIVE, hints: CASE_HINTS });
const SUITE_CASE = object({ props: caseProps(), required: ["id", "input"], exclusive: EXCLUSIVE, hints: CASE_HINTS });
const DEFAULTS = object({ props: { ...optionProps(), expect: expectCheck }, exclusive: EXCLUSIVE });
const SUITE = object({
  props: { $schema: str(), defaults: DEFAULTS, cases: arrayOf(SUITE_CASE, 1) },
  required: ["cases"],
});

/** Validate one parsed case file (single case or suite). Returns every issue; empty means valid. */
export function caseFileIssues(doc: unknown): SpecIssue[] {
  const out: SpecIssue[] = [];
  if (isPlainObject(doc) && "cases" in doc) SUITE(doc, "", out);
  else CASE(doc, "", out);
  // Cross-field: runs vs min_passes (only knowable when both are literal).
  const check = (c: unknown, at: string) => {
    if (!isPlainObject(c)) return;
    const runs = typeof c.runs === "number" ? c.runs : 1;
    if (typeof c.min_passes === "number" && Number.isInteger(c.min_passes) && c.min_passes > runs) {
      issue(out, joinPath(at, "min_passes"), "range", `min_passes ${c.min_passes} is greater than runs (${runs})`);
    }
  };
  if (isPlainObject(doc) && Array.isArray(doc.cases)) for (const [i, c] of doc.cases.entries()) check(c, `cases[${i}]`);
  else check(doc, "");
  return out;
}

/** Validate an inline Expect (from `t.meets(...)` or `toMeet(...)`). */
export function expectIssues(value: unknown, at = "expect"): SpecIssue[] {
  const out: SpecIssue[] = [];
  EXPECT(value, at, out);
  return out;
}
