import { z } from "zod";

/**
 * The YAML case format. Objects are strict so a typo like `not_caled` fails validation
 * instead of silently passing.
 */

// ---------- Ranges and budgets ----------

/** A number means "exactly N". An object gives inclusive bounds. */
export const RangeSchema = z.union([
  z.number().int().nonnegative(),
  z
    .strictObject({
      min: z.number().nonnegative().optional(),
      max: z.number().nonnegative().optional(),
    })
    .refine((r) => r.min === undefined || r.max === undefined || r.min <= r.max, {
      message: "min must be <= max",
    }),
]).meta({ id: "Range" });
export type Range = z.infer<typeof RangeSchema>;

/** A number means "at most N". */
export const BudgetLimitSchema = z.union([
  z.number().nonnegative(),
  z.strictObject({ max: z.number().nonnegative() }),
]);
export type BudgetLimit = z.infer<typeof BudgetLimitSchema>;

// ---------- Matchers ----------

export const MATCHER_OPERATORS = [
  "equals",
  "contains",
  "icontains",
  "not_contains",
  "regex",
  "starts_with",
  "ends_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "length",
  "type",
  "exists",
  "schema",
  "path",
  "any_of",
  "all_of",
  "not",
  "judge",
] as const;
export type MatcherOperator = (typeof MATCHER_OPERATORS)[number];

export const JudgeSpecSchema = z.strictObject({
  rubric: z.string().min(1).describe("What a passing answer looks like, in plain language."),
  threshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Minimum score (0 to 1) to pass. Defaults to the judge's own pass/fail."),
  judge: z.string().optional().describe("Name of a judge registered in config. Defaults to 'default'."),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type JudgeSpec = z.infer<typeof JudgeSpecSchema>;

export type Matcher =
  | string
  | number
  | boolean
  | null
  | MatcherOps
  | Matcher[]
  | { [key: string]: Matcher };

export interface MatcherOps {
  equals?: unknown;
  contains?: unknown;
  icontains?: string;
  not_contains?: unknown;
  regex?: string | { pattern: string; flags?: string };
  starts_with?: string;
  ends_with?: string;
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  length?: Range;
  type?: "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";
  exists?: boolean;
  schema?: Record<string, unknown>;
  path?: Record<string, Matcher>;
  any_of?: Matcher[];
  all_of?: Matcher[];
  not?: Matcher;
  judge?: JudgeSpec;
}

export const MatcherSchema: z.ZodType<Matcher> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    MatcherOpsSchema,
    z.array(MatcherSchema),
    z.record(z.string(), MatcherSchema),
  ]).meta({ id: "Matcher" }),
);

export const MatcherOpsSchema: z.ZodType<MatcherOps> = z.lazy(() =>
  z
    .strictObject({
      equals: z.unknown().optional().describe("Deep equality."),
      contains: z
        .unknown()
        .optional()
        .describe("Substring for strings; for arrays, some element matches this matcher."),
      icontains: z.string().optional().describe("Case-insensitive substring."),
      not_contains: z.unknown().optional().describe("Negation of contains."),
      regex: z
        .union([z.string(), z.strictObject({ pattern: z.string(), flags: z.string().optional() })])
        .optional()
        .describe("JavaScript regular expression tested against the string form of the value."),
      starts_with: z.string().optional(),
      ends_with: z.string().optional(),
      gt: z.number().optional(),
      gte: z.number().optional(),
      lt: z.number().optional(),
      lte: z.number().optional(),
      length: RangeSchema.optional().describe("Length of a string or array, or key count of an object."),
      type: z
        .enum(["string", "number", "integer", "boolean", "object", "array", "null"])
        .optional(),
      exists: z.boolean().optional().describe("true: value is present and not null."),
      schema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("JSON Schema. Strings that hold JSON are parsed first."),
      path: z
        .record(z.string(), MatcherSchema)
        .optional()
        .describe("Map of JSONPath (e.g. $.items[0].id or $.items[*].id) to a matcher. Every resolved value must match."),
      any_of: z.array(MatcherSchema).optional(),
      all_of: z.array(MatcherSchema).optional(),
      not: MatcherSchema.optional(),
      judge: JudgeSpecSchema.optional().describe("LLM-as-judge. Requires a judge plugin in config."),
    })
    .refine((o) => Object.keys(o).length > 0, { message: "matcher object must not be empty" })
    .meta({ id: "MatcherOps" }),
);

// ---------- Tool expectations ----------

export const ToolCallMatcherSchema = z.strictObject({
  name: z.string().describe("Tool name."),
  args: MatcherSchema.optional().describe(
    "Matcher for the call arguments. Plain objects match partially: listed keys must match, extra keys are allowed.",
  ),
  result: MatcherSchema.optional().describe("Matcher for the tool result."),
  error: z
    .union([z.boolean(), MatcherSchema])
    .optional()
    .describe("false: the call succeeded. true: it failed. A matcher: the error message matches."),
  match: z
    .enum(["any", "all", "first", "last"])
    .optional()
    .describe("Which calls to this tool must satisfy the matchers. Default: any."),
  nth: z.number().int().positive().optional().describe("Check only the nth call (1-based) to this tool."),
  count: RangeSchema.optional().describe("How many calls must satisfy the matchers. Overrides match."),
});
export type ToolCallMatcher = z.infer<typeof ToolCallMatcherSchema>;

export const OrderConstraintSchema = z.strictObject({
  before: z.string(),
  after: z.string(),
});

export const ToolsExpectSchema = z.strictObject({
  called: z.array(z.string()).optional().describe("Each tool is called at least once, in any order."),
  in_order: z
    .array(z.string())
    .optional()
    .describe("These tools appear in this relative order. Other calls may be interleaved."),
  exactly: z
    .array(z.string())
    .optional()
    .describe("The full tool-call sequence equals this list. Nothing extra, nothing missing."),
  not_called: z.array(z.string()).optional().describe("None of these tools is called."),
  only: z.array(z.string()).optional().describe("No tool outside this allow-list is called."),
  first: z.string().optional().describe("The first tool call is this tool."),
  last: z.string().optional().describe("The last tool call is this tool."),
  count: RangeSchema.optional().describe("Total number of tool calls."),
  counts: z.record(z.string(), RangeSchema).optional().describe("Per-tool call counts."),
  order: z
    .array(OrderConstraintSchema)
    .optional()
    .describe("Pairwise ordering: the first call to `before` happens before the first call to `after`."),
  calls: z.array(ToolCallMatcherSchema).optional().describe("Argument, result and error matchers."),
  no_errors: z.boolean().optional().describe("No tool call returned an error."),
}).meta({ id: "ToolsExpect" });
export type ToolsExpect = z.infer<typeof ToolsExpectSchema>;

// ---------- Budgets ----------

export const BudgetSchema = z.strictObject({
  tokens: BudgetLimitSchema.optional().describe("Input plus output tokens across all model calls."),
  input_tokens: BudgetLimitSchema.optional(),
  output_tokens: BudgetLimitSchema.optional(),
  cost_usd: BudgetLimitSchema.optional().describe("Total cost in USD. Uses reported cost or the price table."),
  latency_ms: BudgetLimitSchema.optional().describe("Wall-clock latency of the run."),
}).meta({ id: "Budget" });
export type Budget = z.infer<typeof BudgetSchema>;

// ---------- Custom assertions ----------

export const CustomAssertionSchema = z.strictObject({
  use: z.string().describe("Name of an assertion plugin registered in config."),
  with: z.unknown().optional().describe("Options passed to the plugin."),
});

// ---------- Expectations ----------

export const ExpectSchema = z.strictObject({
  tools: z
    .union([z.array(z.string()), ToolsExpectSchema])
    .optional()
    .describe("A list is shorthand for `called`."),
  model_calls: RangeSchema.optional().describe("Number of model calls (round trips)."),
  budget: BudgetSchema.optional(),
  output: z
    .union([z.array(MatcherSchema), MatcherSchema])
    .optional()
    .describe("Matcher (or list of matchers, all must pass) for the final output."),
  error: z
    .union([z.boolean(), MatcherSchema])
    .optional()
    .describe("Default false: the agent must not throw. true or a matcher: the run must fail this way."),
  custom: z.array(CustomAssertionSchema).optional(),
}).meta({ id: "Expect" });
export type Expect = z.infer<typeof ExpectSchema>;

// ---------- Input ----------

export const ChatMessageSchema = z.strictObject({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const InputSchema = z.union([
  z.string().describe("A single user prompt."),
  z
    .strictObject({
      prompt: z.string().optional().describe("A single user prompt, appended after `messages`."),
      messages: z.array(ChatMessageSchema).optional().describe("Conversation history sent in one agent call."),
      turns: z
        .array(z.string())
        .optional()
        .describe("Scripted user turns. The agent runs once per turn with the growing history."),
      context: z.record(z.string(), z.unknown()).optional().describe("Free-form data passed to the agent."),
    })
    .refine((i) => i.prompt !== undefined || (i.messages?.length ?? 0) > 0 || (i.turns?.length ?? 0) > 0, {
      message: "input needs prompt, messages or turns",
    }),
]);
export type CaseInput = z.infer<typeof InputSchema>;

// ---------- Case ----------

const caseFields = {
  id: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "use letters, digits, dot, dash, underscore")
    .describe("Unique case id. Also names the fixture file."),
  description: z.string().optional(),
  tags: z.array(z.string()).optional().describe("e.g. golden, full, refunds. Filter with --tag."),
  agent: z.string().optional().describe("Agent name from config. Optional when config has one agent."),
  skip: z.union([z.boolean(), z.string()]).optional().describe("true or a reason string."),
  input: InputSchema,
  fixture: z.string().optional().describe("Fixture path relative to this file. Default: __fixtures__/<id>.json"),
  runs: z.number().int().positive().optional().describe("Live runs per case. Default 1."),
  pass_threshold: z
    .number()
    .positive()
    .optional()
    .describe("Runs that must pass: an integer count (4 of 5) or a fraction (0.8). Default: all."),
  retries: z.number().int().nonnegative().optional().describe("Retries when the agent throws (infra errors)."),
  timeout_ms: z.number().int().positive().optional(),
  expect: ExpectSchema,
};

export const CaseSchema = z.strictObject(caseFields).meta({ id: "Case" });
export type Case = z.infer<typeof CaseSchema>;

export const CaseDefaultsSchema = z.strictObject({
  tags: caseFields.tags,
  agent: caseFields.agent,
  skip: caseFields.skip,
  runs: caseFields.runs,
  pass_threshold: caseFields.pass_threshold,
  retries: caseFields.retries,
  timeout_ms: caseFields.timeout_ms,
  expect: ExpectSchema.optional(),
});
export type CaseDefaults = z.infer<typeof CaseDefaultsSchema>;

export const SuiteFileSchema = z.strictObject({
  defaults: CaseDefaultsSchema.optional().describe("Merged into every case in this file."),
  cases: z.array(CaseSchema).min(1),
});

export const CaseFileSchema = z.union([CaseSchema, SuiteFileSchema]);
export type CaseFile = z.infer<typeof CaseFileSchema>;
