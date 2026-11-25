export { PACKAGE_NAME, PRODUCT_NAME, VERSION, CLI_NAME } from "./meta.js";

export * from "./trajectory.js";
export * from "./schema.js";
export type { Agent, AgentInput } from "./agent.js";
export { Recorder } from "./recorder.js";

export { match, deepEqual, isOperatorObject, inRange, type MatchContext, type JudgeVerdict } from "./matchers.js";
export { queryPath } from "./jsonpath.js";
export { DEFAULT_PRICES, findPrice, callCost, trajectoryCost, mergePrices, type ModelPrice, type PriceTable } from "./pricing.js";
export {
  evaluate,
  assertTools,
  assertBudget,
  assertOutput,
  type AssertionResult,
  type AssertionPlugin,
  type AssertionOutcome,
  type EvalContext,
} from "./assertions/index.js";

export { defineConfig, loadConfig, resolveConfig, type Config, type ResolvedConfig, type Judge } from "./config.js";
export { loadCases, parseCaseFile, filterCases, fixturePathFor, CaseLoadError, type LoadedCase, type CaseFilter } from "./loader.js";
export { readFixture, writeFixture, FixtureSchema, type Fixture } from "./fixtures.js";
export {
  runCase,
  runCases,
  runAgentOnce,
  requiredPasses,
  type Mode,
  type CaseResult,
  type RunSummary,
  type RunAttempt,
  type RunOptions,
} from "./runner.js";
export { render, renderPretty, renderJson, renderJunit, renderMarkdown, trajectoryStats, type ReporterName } from "./reporters/index.js";
export { llmJudge, parseVerdict, defaultJudgePrompt } from "./judge.js";

export { fromFunction } from "./adapters/function.js";
export { openaiToolLoop, type OpenAICompatibleClient, type OpenAIToolLoopOptions } from "./adapters/openai.js";
export { anthropicToolLoop, type AnthropicMessagesClient, type AnthropicToolLoopOptions } from "./adapters/anthropic.js";
export { fromOtelTrace, type OtelImportOptions } from "./adapters/otel.js";
export type { ToolDefinition, ToolSet } from "./adapters/tools.js";
export { caseJsonSchema } from "./json-schema.js";
