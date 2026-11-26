/**
 * Viewport Evals error types. All extend core's ViewportError, so `instanceof ViewportError` works across every
 * Viewport package. Codes are stable API (`evals.<reason>`), documented at docs.getviewport.com/errors/<code>.
 */
import { ViewportError, type ViewportErrorOptions } from "@viewportai/core";

export type EvalsErrorCode =
  | "evals.case_invalid"
  | "evals.invariant_invalid"
  | "evals.config_invalid"
  | "evals.agent_not_found"
  | "evals.fixture_missing"
  | "evals.fixture_stale"
  | "evals.fixture_invalid"
  | "evals.recording_miss"
  | "evals.replay_blocked"
  | "evals.nothing_captured"
  | "evals.judgment_missing"
  | "evals.plugin_not_found"
  | "evals.unpriced_model"
  | "evals.judge_needs_async"
  | "evals.judge_invalid"
  | "evals.plugin_options_invalid"
  | "evals.script_exhausted"
  | "evals.run_failed"
  | "evals.export_failed"
  | "evals.simulated_time_exceeded"
  | "evals.clock_unsupported"
  | "evals.world_invalid"
  | "evals.world_not_found"
  | "evals.world_fault"
  | "evals.import_invalid"
  | "evals.import_failed"
  | "evals.replay_tool_miss";

export class ViewportEvalsError extends ViewportError {
  declare readonly code: EvalsErrorCode;
  constructor(code: EvalsErrorCode, message: string, options?: ViewportErrorOptions) {
    super(code, message, options);
  }
}

/** A fixture is missing, stale or unreadable. */
export class FixtureError extends ViewportEvalsError {}

/** The agent or a lookup could not be resolved from config. */
export class ConfigError extends ViewportEvalsError {}
