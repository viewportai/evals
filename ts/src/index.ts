/**
 * @viewportai/evals: trajectory tests for AI agents. Check what an agent did (tools, arguments, round trips, cost,
 * approvals, output), record model traffic once and replay it offline, in code or as YAML cases.
 *
 * ```ts
 * import { trace, lte } from "@viewportai/evals";
 *
 * const t = await trace(() => supportAgent.run("My order A-1001 arrived damaged."));
 * expect(t.toolNames).toEqual(["lookup_order", "issue_refund"]);
 * expect(t).toHaveCalledTool("issue_refund", { order_id: "A-1001", amount: lte(100) });
 * ```
 */

// Core's tool and event primitives, so agents under test need one import (the same objects as @viewportai/core).
export { defineTool, emit, type Tool, withToolServer } from "@viewportai/core";
// Cases
export { DEFAULT_CASES, isCaseDocument, type LoadCasesOptions, loadCases, loadCasesSync } from "./case/files.js";
export { CaseLoadError, type LoadedCase, parseCaseFile } from "./case/load.js";
export type {
  AgentsExpect,
  ApprovalStatus,
  ApprovalsExpect,
  BaselineExpect,
  BudgetExpect,
  BudgetKey,
  Case,
  CaseClock,
  CaseDefaults,
  CaseDocument,
  CaseInputSpec,
  CaseOptions,
  ChatMessage,
  ErrorExpect,
  EventExpect,
  Expect,
  ReplayToolsSpec,
  ScriptStep,
  SequenceExpect,
  SkillsExpect,
  SuiteDocument,
  ToolCallExpect,
  ToolsExpect,
  UseItem,
  Which,
} from "./case/types.js";
export {
  type ClockPatch,
  currentSimulatedClock,
  type PatchOptions,
  SimulatedClock,
  type SimulatedClockOptions,
  simulatedClock,
} from "./clock/index.js";
// Config
export {
  type Agent,
  type CaseInput,
  configFromEnv,
  defineConfig,
  type EvalsConfig,
  type LoadConfigOptions,
  loadConfig,
  type ReplayOptions,
  type ResolvedConfig,
  resolveConfig,
  type ViewportConfig,
  validateConfig,
} from "./config.js";
// Behavior diffs (evals/trajectory_diff/v1)
export {
  type ArgChange,
  type Delta,
  type DiffStep,
  formatDiff,
  type TrajectoryDiff,
  type TrajectoryDiffOptions,
  trajectoryDiff,
} from "./diff/index.js";
// Errors
export { ConfigError, type EvalsErrorCode, FixtureError, ViewportEvalsError } from "./errors.js";
// Evaluation
export {
  type AssertionPlugin,
  type AssertionResult,
  type EvalContext,
  evaluate,
  type PluginArgs,
  type PluginOutcome,
} from "./expect/evaluate.js";
// Matchers
export {
  allOf,
  anyOf,
  contains,
  endsWith,
  equals,
  exists,
  fields,
  gt,
  gte,
  icontains,
  is,
  jsonpath,
  jsonSchema,
  judge,
  len,
  lt,
  lte,
  m,
  not,
  notContains,
  regex,
  startsWith,
} from "./expect/helpers.js";
export {
  type AssertionDefinition,
  type DefinedAssertion,
  defineAssertion,
  type StandardSchemaV1,
  validatePluginOptions,
} from "./expect/plugins.js";
// Fixtures and replay
export {
  type Fixture,
  type FixtureRun,
  type FixtureStore,
  fileFixtureStore,
  fileFixtureStoreAt,
  fixturePathFor,
  formatFixture,
  type Judgment,
  memoryFixtureStore,
  parseFixture,
} from "./fixture.js";
// Production traces to tests (`viewport-evals import`)
export {
  braintrustTraces,
  type ImportedTrace,
  type ImportOptions,
  importTraces,
  langfuseTraces,
  langsmithTraces,
  parseTraces,
  redactTrajectory,
  sampleTraces,
  type TraceFormat,
} from "./import/index.js";
// Invariants (invariant/v1, core's document, shared with Viewport HITL)
export {
  type ApprovalSelector,
  type EventSelector,
  type Invariant,
  InvariantLoadError,
  type InvariantsExpect,
  type InvariantsFileRef,
  loadInvariants,
  loadInvariantsSync,
  type ParsedInvariant,
  parseInvariantsFile,
  type Selector,
  type ToolSelector,
  type Violation,
  violations,
} from "./invariants/index.js";
// Judges and pricing
export {
  type FakeJudge,
  fakeJudge,
  type Judge,
  type JudgeRequest,
  type JudgeVerdict,
  judgePrompt,
  type LlmJudgeOptions,
  llmJudge,
} from "./judge/index.js";
// The model qualification matrix (run --model / models:): the summary and the side-by-side table.
export { type Flake, type ModelRow, modelSummary, modelsMarkdown, modelsTable } from "./matrix.js";
export { DEFAULT_PRICES, type ModelPrice, mergePrices, type PriceTable, trajectoryCost } from "./pricing.js";
export {
  type Exchange,
  type ReplayMiss,
  ReplayMissError,
  type ReplayMode,
  ReplaySession,
  type ReplaySessionOptions,
  type SseEvent,
  withReplay,
} from "./replay/index.js";
export { type OnMiss, RecordedTools, type ToolMiss } from "./replay/tools.js";
// Reporters
export * from "./report/index.js";
// Running
export { RepeatError, type RepeatOptions, repeat } from "./run/repeat.js";
export {
  defaultMode,
  isCi,
  MODES,
  type Mode,
  type Report,
  type RunOptions,
  type RunResult,
  type RunStats,
  requiredPasses,
  runCase,
  runCases,
  type Status,
  type Verdict,
} from "./run/runner.js";
// Simulated users (DESIGN 20.5): turn producers for the case runner (`user:`) and `converse` in code.
export {
  type Conversation,
  type ConversationMessage,
  converse,
  DEFAULT_MAX_TURNS,
  type OpenevalsUser,
  openevalsUser,
  simulatedMessage,
  type UserTurn,
} from "./simulate.js";
// Capture
export {
  AUTO_INSTRUMENT,
  type CaptureSource,
  type Check,
  dedupeEvents,
  dedupeModelCalls,
  dedupeToolCalls,
  type InstrumentOption,
  instrument,
  SOURCE_ATTRIBUTE,
  setTraceFixtureResolver,
  Trace,
  type TraceFixtureResolver,
  type TraceFixtureTarget,
  type TraceOptions,
  type TraceUsage,
  trace,
} from "./trace/index.js";
// Simulated worlds (packs: `@viewportai/evals/worlds`)
export {
  type CreateOptions,
  defineWorld,
  type Seed,
  World,
  type WorldCall,
  type WorldChange,
  WorldError,
  type WorldExpect,
  type WorldFault,
  type WorldHandler,
  WorldInstance,
  type WorldOptions,
  type WorldToolOptions,
} from "./world/index.js";
