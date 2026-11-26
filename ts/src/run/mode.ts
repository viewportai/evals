/**
 * Which mode a run uses. Under CI the default is strict replay, and a mode committed to the config file cannot
 * quietly turn that into a run that calls models: it needs `ciOverride: true` (`ci_override` in Python) next to it.
 * A `--mode` flag or `VIEWPORT_EVALS_MODE` is an explicit choice and wins. Every way CI ends up calling models prints
 * one warning. The Python twin is `_run/mode.py`; spec/conformance/replay/mode.yaml pins both.
 */
import type { Mode } from "./runner.js";

export interface ModeInputs {
  /** `--mode` (or `--rerecord`). */
  flag?: Mode | undefined;
  /** `VIEWPORT_EVALS_MODE`. */
  env?: Mode | undefined;
  /** `mode` from the config file. */
  config?: Mode | undefined;
  /** `ciOverride` from the config file: let its `mode` apply under CI. */
  ciOverride?: boolean | undefined;
  ci: boolean;
}

export interface ResolvedMode {
  mode: Mode;
  /** One line for stderr when CI runs a mode that calls models, or ignores the config's mode. */
  warning?: string;
}

/** Modes that may call a model provider. */
const LIVE_MODES: ReadonlySet<Mode> = new Set(["auto", "record", "live"]);

export function resolveMode(inputs: ModeInputs): ResolvedMode {
  const { flag, env, config, ciOverride, ci } = inputs;
  const chosen: [Mode, string] | undefined =
    flag !== undefined
      ? [flag, "--mode"]
      : env !== undefined
        ? [env, "VIEWPORT_EVALS_MODE"]
        : config !== undefined && (!ci || ciOverride === true || !LIVE_MODES.has(config))
          ? [config, "the config file with ciOverride"]
          : undefined;
  if (chosen !== undefined) {
    const [mode, source] = chosen;
    if (!ci || !LIVE_MODES.has(mode)) return { mode };
    return {
      mode,
      warning: `warning: CI is set and mode is "${mode}" (from ${source}): model calls can reach the network and cost money.`,
    };
  }
  if (config !== undefined) {
    return {
      mode: "replay",
      warning: `warning: CI is set, so this run uses replay; the config file's mode "${config}" is ignored. To run it in CI, set ciOverride (Python: ci_override) to true next to it, pass --mode, or set VIEWPORT_EVALS_MODE.`,
    };
  }
  return { mode: ci ? "replay" : "auto" };
}
