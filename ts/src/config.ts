/**
 * Configuration: `viewport.config.ts` at the project root, key `evals` (FOUNDATIONS 7).
 *
 * Precedence, highest first: explicit options (CLI flags, function arguments) > environment (`VIEWPORT_EVALS_*`) >
 * config file > defaults. `loadConfig` reads the environment; `resolveConfig` reads it only when you pass `env`, so
 * programmatic callers stay deterministic.
 *
 * | Env var                        | Config key    | Value                                   |
 * |--------------------------------|---------------|-----------------------------------------|
 * | `VIEWPORT_EVALS_MODE`          | `mode`        | auto, replay, record, rescore, live     |
 * | `VIEWPORT_EVALS_CONCURRENCY`   | `concurrency` | positive integer                        |
 * | `VIEWPORT_EVALS_CASES`         | `cases`       | comma-separated globs                   |
 * | `VIEWPORT_EVALS_FIXTURES_DIR`  | `fixturesDir` | directory, relative to the working dir  |
 * | `VIEWPORT_EVALS_INSTRUMENT`    | `instrument`  | true, false, or comma-separated slugs   |
 * | `VIEWPORT_EVALS_RESULTS_DIR`   | `resultsDir`  | directory, relative to the working dir  |
 * | `VIEWPORT_EVALS_MODELS`        | `models`      | comma-separated model names             |
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Judge, Trajectory } from "@viewportai/core";
import type { ChatMessage } from "./case/types.js";
import { ConfigError } from "./errors.js";
import type { AssertionPlugin } from "./expect/evaluate.js";
import { type ModelPrice, mergePrices, type PriceTable } from "./pricing.js";
import type { Exchange } from "./replay/index.js";
import type { Mode } from "./run/runner.js";
import { didYouMean, isPlainObject } from "./util.js";
import { type AnyWorld, World, type WorldInstance } from "./world/world.js";
import { packs } from "./worlds/index.js";

// Kept local (not imported from run/runner) to avoid a runtime import cycle; a test pins it to MODES.
const MODE_VALUES: readonly Mode[] = ["auto", "replay", "record", "rescore", "live"];

/** What a registered agent receives for one turn of a case. */
export interface CaseInput {
  /** The newest user message. */
  prompt: string;
  /** Every message so far, ending with the newest user message (prior agent outputs are assistant messages). */
  history: ChatMessage[];
  /** `input.context` from the case, untouched. */
  context: Record<string, unknown>;
  /** Mutable state that persists across the turns of one run. */
  session: Record<string, unknown>;
  caseId: string;
  /** 0-based conversation turn. */
  turn: number;
  /** Aborted on `timeout_ms`. */
  signal: AbortSignal;
  /**
   * The case's simulated worlds by their name under `world:`: fresh instances per run (and per retry), shared by
   * the turns of one run. Give `input.worlds.shop.tools` to the agent. Empty when the case declares none.
   */
  worlds: Readonly<Record<string, WorldInstance<object>>>;
  /**
   * What started this episode in an `input.script` case: `{ type: "user", content }`, an approval (`{ type:
   * "approval", status, ... }`) or the step's own typed event. `null` outside scripts.
   */
  event: Readonly<Record<string, unknown>> | null;
  /** 0-based index of the `input.script` step this call runs (events carry `episode_id: "ep_<episode>"`). */
  episode: number;
  /**
   * The model this run qualifies (`run --model a,b` / `models:`): call it with this model. `undefined` outside a model
   * matrix, so the agent keeps its default.
   */
  model?: string;
}

/** An agent for YAML cases: run one turn, return the output. Capture happens around it. */
export type Agent = (input: CaseInput) => unknown;

export interface ReplayOptions {
  /** Extra hosts to record and replay, beyond the model providers. */
  hosts?: readonly string[];
  /** Dotted request-body paths to ignore when matching (volatile fields). */
  ignore?: readonly string[];
  /** Runs on every exchange before it is written, after the built-in secret masks. */
  redact?: (exchange: Exchange) => Exchange;
  /** Runs on every trajectory before it is written to a fixture, after the built-in secret masks. */
  redactTrajectory?: (trajectory: Trajectory) => Trajectory;
  /**
   * Hosts strict replay lets through: your own tool services, a local database. Everything else without a recording
   * fails the case with `evals.replay_blocked`, loopback included (`localhost` also covers 127.0.0.0/8 and ::1).
   */
  allowHosts?: readonly string[];
}

export interface EvalsConfig {
  /** The agent for cases that name none. */
  agent?: Agent;
  /** Named agents (`agent:` in a case). */
  agents?: Record<string, Agent>;
  /** Case globs. Default `evals/**\/*.yaml`. */
  cases?: string | string[];
  /**
   * Default mode. Default: `replay` under `CI=true`, else `auto`. Under CI a mode that calls models (auto, record,
   * live) is ignored with a warning unless `ciOverride` is true.
   */
  mode?: Mode;
  /** Let `mode` apply under CI even when it calls models. Prints a warning on every such run. */
  ciOverride?: boolean;
  /** USD per million tokens, merged over the bundled table. */
  pricing?: Record<string, ModelPrice>;
  /** Assertion plugins for YAML `use:`. */
  assertions?: Record<string, AssertionPlugin>;
  /** Judges for `judge` matchers; `default` is used when a matcher names none. */
  judges?: Record<string, Judge>;
  /** Directory for case fixtures, relative to the config file. Default: `__fixtures__` next to each case file. */
  fixturesDir?: string;
  /** Cases in parallel. Default 4. */
  concurrency?: number;
  replay?: ReplayOptions;
  /** Framework adapters to install: `true` (auto, the default), `false`, or a list of slugs. */
  instrument?: boolean | string[];
  /** Headroom `--accept` adds when it fills budget placeholders, as a fraction. Default 0.2 (20%). */
  acceptHeadroom?: number;
  /** The results directory the viewer reads, relative to the config file. Default `.viewport/evals/runs`. */
  resultsDir?: string;
  /** Worlds for YAML `world: { <name>: { use: <key> } }`. The packs (crm, calendar, payments, inbox) resolve too. */
  worlds?: Record<string, AnyWorld>;
  /**
   * The model qualification matrix (`run --model a,b`): every case runs once per model with `CaseInput.model` set,
   * one verdict per model. Default: one run with no model.
   */
  models?: string[];
}

/** The whole `viewport.config.ts`. Each Viewport package reads only its own key. */
export interface ViewportConfig {
  evals?: EvalsConfig;
  [pkg: string]: unknown;
}

/** Identity function that gives you types and inference in `viewport.config.ts`. */
export function defineConfig<const C extends ViewportConfig>(config: C): C {
  return config;
}

export interface ResolvedConfig {
  agents: Readonly<Record<string, Agent>>;
  defaultAgent?: Agent;
  cases: string[];
  /** Set when the file or the environment chose a mode; otherwise the runner's default applies. */
  mode?: Mode;
  /** Where `mode` came from. */
  modeSource?: "env" | "file";
  /** `ciOverride` from the file. */
  ciOverride: boolean;
  prices: PriceTable;
  assertions: Readonly<Record<string, AssertionPlugin>>;
  judges: Readonly<Record<string, Judge>>;
  fixturesDir?: string;
  concurrency: number;
  replay: ReplayOptions;
  instrument: boolean | string[];
  acceptHeadroom: number;
  /** Absolute path of the results directory. */
  resultsDir: string;
  worlds: Readonly<Record<string, AnyWorld>>;
  /** The model matrix; empty for one run with no model. */
  models: string[];
  /** Directory of the config file, or the working directory. */
  rootDir: string;
  path?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const KEYS: Readonly<Record<keyof EvalsConfig, string>> = {
  agent: "a function (input) => output",
  agents: "an object of agent functions",
  cases: "a glob or a list of globs",
  mode: `one of ${MODE_VALUES.join(", ")}`,
  ciOverride: "true or false",
  pricing: "an object of { input, output, cache_read?, cache_write? } per model",
  assertions: "an object of assertion plugins",
  judges: "an object of judge functions",
  fixturesDir: "a directory path",
  concurrency: "a positive integer",
  replay: "{ hosts?, allowHosts?, ignore?, redact?, redactTrajectory? }",
  instrument: "true, false or a list of adapter slugs",
  acceptHeadroom: "a number >= 0",
  resultsDir: "a directory path",
  worlds: "an object of worlds (defineWorld)",
  models: "a list of model names",
};

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isFnRecord = (v: unknown): boolean => isPlainObject(v) && Object.values(v).every((x) => typeof x === "function");
const isPositiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

const CHECKS: Readonly<Record<keyof EvalsConfig, (v: unknown) => boolean>> = {
  agent: (v) => typeof v === "function",
  agents: isFnRecord,
  cases: (v) => typeof v === "string" || isStringList(v),
  mode: (v) => (MODE_VALUES as readonly unknown[]).includes(v),
  ciOverride: (v) => typeof v === "boolean",
  pricing: (v) =>
    isPlainObject(v) &&
    Object.values(v).every((p) => isPlainObject(p) && typeof p.input === "number" && typeof p.output === "number"),
  assertions: (v) => isPlainObject(v) && Object.values(v).every((p) => typeof p === "function" || isPlainObject(p)),
  judges: isFnRecord,
  fixturesDir: (v) => typeof v === "string" && v !== "",
  concurrency: isPositiveInt,
  replay: (v) =>
    isPlainObject(v) &&
    (v.hosts === undefined || isStringList(v.hosts)) &&
    (v.allowHosts === undefined || isStringList(v.allowHosts)) &&
    (v.ignore === undefined || isStringList(v.ignore)) &&
    (v.redact === undefined || typeof v.redact === "function") &&
    (v.redactTrajectory === undefined || typeof v.redactTrajectory === "function"),
  instrument: (v) => typeof v === "boolean" || isStringList(v),
  acceptHeadroom: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
  resultsDir: (v) => typeof v === "string" && v !== "",
  worlds: (v) => isPlainObject(v) && Object.values(v).every((w) => w instanceof World),
  models: (v) => isStringList(v) && v.every((m) => m.trim() !== ""),
};

/** Check the shape of an `evals` config object. Throws ConfigError naming the key, what it expects, and a did-you-mean. */
export function validateConfig(config: unknown, where = "evals"): asserts config is EvalsConfig {
  if (!isPlainObject(config)) throw new ConfigError("evals.config_invalid", `${where}: must be an object`);
  const known = Object.keys(KEYS);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    if (!(key in KEYS)) {
      const hint = didYouMean(key, known);
      problems.push(`${where}.${key}: unknown option${hint ? `. Did you mean "${hint}"?` : ""}`);
      continue;
    }
    const k = key as keyof EvalsConfig;
    if (!CHECKS[k](value)) problems.push(`${where}.${key}: must be ${KEYS[k]}`);
  }
  if (problems.length) throw new ConfigError("evals.config_invalid", problems.join("\n"), { details: { problems } });
}

const list = (s: string): string[] =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");

/** The `evals` settings the environment provides. Invalid values throw ConfigError naming the variable. */
export function configFromEnv(env: Env): Partial<EvalsConfig> {
  const out: Partial<EvalsConfig> = {};
  const get = (k: string): string | undefined => {
    const v = env[`VIEWPORT_EVALS_${k}`];
    return v === undefined || v.trim() === "" ? undefined : v.trim();
  };
  const bad = (k: string, what: string): never => {
    throw new ConfigError("evals.config_invalid", `VIEWPORT_EVALS_${k} must be ${what}`);
  };
  const mode = get("MODE");
  if (mode !== undefined)
    out.mode = (MODE_VALUES as readonly string[]).includes(mode) ? (mode as Mode) : bad("MODE", KEYS.mode);
  const concurrency = get("CONCURRENCY");
  if (concurrency !== undefined) {
    const n = Number(concurrency);
    out.concurrency = isPositiveInt(n) ? n : bad("CONCURRENCY", KEYS.concurrency);
  }
  const cases = get("CASES");
  if (cases !== undefined) out.cases = list(cases);
  const fixturesDir = get("FIXTURES_DIR");
  if (fixturesDir !== undefined) out.fixturesDir = fixturesDir;
  const resultsDir = get("RESULTS_DIR");
  if (resultsDir !== undefined) out.resultsDir = resultsDir;
  const models = get("MODELS");
  if (models !== undefined) out.models = list(models);
  const instrument = get("INSTRUMENT");
  if (instrument !== undefined) {
    const v = instrument.toLowerCase();
    out.instrument = v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : list(instrument);
  }
  return out;
}

/**
 * Resolve an `evals` config object. `rootDir` anchors relative paths from the file; environment values (when `env`
 * is given) override the file, and relative paths from the environment resolve against `cwd`.
 */
export function resolveConfig(
  config: EvalsConfig = {},
  rootDir = process.cwd(),
  path?: string,
  env: Env = {},
  cwd = process.cwd(),
): ResolvedConfig {
  validateConfig(config);
  const fromEnv = configFromEnv(env);
  const cases = fromEnv.cases ?? config.cases;
  const r: ResolvedConfig = {
    agents: config.agents ?? {},
    cases: cases === undefined ? ["evals/**/*.yaml"] : Array.isArray(cases) ? cases : [cases],
    prices: mergePrices(config.pricing),
    assertions: config.assertions ?? {},
    judges: config.judges ?? {},
    concurrency: fromEnv.concurrency ?? config.concurrency ?? 4,
    ciOverride: config.ciOverride === true,
    replay: config.replay ?? {},
    instrument: fromEnv.instrument ?? config.instrument ?? true,
    acceptHeadroom: config.acceptHeadroom ?? 0.2,
    resultsDir:
      fromEnv.resultsDir !== undefined
        ? resolve(cwd, fromEnv.resultsDir)
        : resolve(rootDir, config.resultsDir ?? DEFAULT_RESULTS_DIR),
    worlds: config.worlds ?? {},
    models: [...new Set((fromEnv.models ?? config.models ?? []).map((m) => m.trim()))],
    rootDir,
  };
  const mode = fromEnv.mode ?? config.mode;
  if (mode !== undefined) {
    r.mode = mode;
    r.modeSource = fromEnv.mode !== undefined ? "env" : "file";
  }
  if (config.agent) r.defaultAgent = config.agent;
  if (fromEnv.fixturesDir !== undefined) r.fixturesDir = resolve(cwd, fromEnv.fixturesDir);
  else if (config.fixturesDir !== undefined) r.fixturesDir = resolve(rootDir, config.fixturesDir);
  if (path !== undefined) r.path = path;
  return r;
}

/** Where runs are written for the viewer, relative to the project root. */
export const DEFAULT_RESULTS_DIR = ".viewport/evals/runs";

export const CONFIG_FILES = ["viewport.config.ts", "viewport.config.mts", "viewport.config.js", "viewport.config.mjs"];

export interface LoadConfigOptions {
  /** Directory to search for `viewport.config.*`. Default: the working directory. */
  cwd?: string;
  /** Environment for `VIEWPORT_EVALS_*`. Default: `process.env`. */
  env?: Env;
  /** Bypass the module cache, so edits to the config and the agent code it imports are picked up (`--watch`). */
  fresh?: boolean;
}

/**
 * Load `viewport.config.*` (with jiti, so TypeScript works without a build step), validate its `evals` key and
 * apply the environment on top.
 */
export async function loadConfig(
  explicitPath?: string,
  options: LoadConfigOptions | string = {},
): Promise<ResolvedConfig> {
  const {
    cwd = process.cwd(),
    env = process.env,
    fresh = false,
  } = typeof options === "string" ? { cwd: options } : options;
  const path = explicitPath
    ? resolve(cwd, explicitPath)
    : CONFIG_FILES.map((f) => resolve(cwd, f)).find((p) => existsSync(p));
  if (explicitPath && (!path || !existsSync(path)))
    throw new ConfigError("evals.config_invalid", `config file not found: ${path}`);
  if (!path) return resolveConfig({}, cwd, undefined, env, cwd);
  let mod: { default?: unknown };
  try {
    if (/\.m?ts$/.test(path)) {
      const { createJiti } = await import("jiti");
      mod = (await createJiti(import.meta.url, { interopDefault: false, moduleCache: !fresh }).import(path)) as {
        default?: unknown;
      };
    } else {
      mod = (await import(`${pathToFileURL(path).href}${fresh ? `?t=${Date.now()}` : ""}`)) as { default?: unknown };
    }
  } catch (err) {
    throw new ConfigError(
      "evals.config_invalid",
      `${path}: failed to load: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  let exported = mod.default;
  if (typeof exported === "function") exported = await (exported as () => unknown)();
  if (!isPlainObject(exported)) {
    throw new ConfigError("evals.config_invalid", `${path}: default export must be defineConfig({ evals: { ... } })`);
  }
  const evals = (exported as ViewportConfig).evals ?? {};
  try {
    validateConfig(evals);
  } catch (err) {
    if (err instanceof ConfigError)
      throw new ConfigError("evals.config_invalid", `${path}: ${err.message}`, { cause: err });
    throw err;
  }
  return resolveConfig(evals, dirname(path), path, env, cwd);
}

/** The world `use: <key>` names: a configured one, else a pack. Throws `evals.world_not_found`. */
export function resolveWorld(key: string, config: ResolvedConfig): AnyWorld {
  const w = config.worlds[key] ?? packs[key];
  if (w) return w;
  const known = [...new Set([...Object.keys(config.worlds), ...Object.keys(packs)])].sort();
  const hint = didYouMean(key, known);
  throw new ConfigError(
    "evals.world_not_found",
    `unknown world "${key}"; registered: ${known.join(", ")}${hint ? `. Did you mean "${hint}"?` : ""}`,
  );
}

/** Pick the agent for a case. */
export function resolveAgent(name: string | undefined, config: ResolvedConfig): { name: string; agent: Agent } {
  if (name !== undefined) {
    const agent = config.agents[name];
    if (!agent) {
      const known = Object.keys(config.agents);
      const hint = didYouMean(name, known);
      throw new ConfigError(
        "evals.agent_not_found",
        `unknown agent "${name}"; registered: ${known.length ? known.join(", ") : "(none)"}${hint ? `. Did you mean "${hint}"?` : ""}`,
      );
    }
    return { name, agent };
  }
  if (config.defaultAgent) return { name: "default", agent: config.defaultAgent };
  const names = Object.keys(config.agents);
  if (names.length === 1) return { name: names[0] as string, agent: config.agents[names[0] as string] as Agent };
  throw new ConfigError(
    "evals.agent_not_found",
    names.length === 0
      ? "no agent is registered: set `evals.agent` in viewport.config.ts"
      : `the case names no agent and several are registered (${names.join(", ")}); add \`agent:\` to the case`,
  );
}
