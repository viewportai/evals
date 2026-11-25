import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Agent } from "./agent.js";
import type { AssertionPlugin } from "./assertions/types.js";
import type { JudgeVerdict } from "./matchers.js";
import { CONFIG_BASENAMES } from "./meta.js";
import { mergePrices, type PriceTable } from "./pricing.js";
import type { Case, JudgeSpec } from "./schema.js";
import type { Trajectory } from "./trajectory.js";

/** An LLM-as-judge (or any grader) that resolves `judge:` matchers. */
export type Judge = (args: {
  value: unknown;
  spec: JudgeSpec;
  case: Case;
  trajectory: Trajectory;
}) => Promise<JudgeVerdict>;

export interface CaseDefaultsConfig {
  runs?: number;
  pass_threshold?: number;
  retries?: number;
  timeout_ms?: number;
}

export interface Config {
  /** Named agents. Cases pick one with `agent:`; optional when there is exactly one. */
  agents?: Record<string, Agent>;
  /** USD per million tokens, merged over the built-in table. */
  pricing?: PriceTable;
  /** Custom assertion plugins, used in YAML as `custom: [{ use: name, with: ... }]`. */
  assertions?: Record<string, AssertionPlugin>;
  /** Judges for `judge:` matchers. The one named "default" is used unless a matcher names another. */
  judges?: Record<string, Judge>;
  /** Directory for fixtures, relative to the config file. Default: __fixtures__ next to each case file. */
  fixturesDir?: string;
  defaults?: CaseDefaultsConfig;
  /** Cases run in parallel. Default 4. */
  concurrency?: number;
}

export interface ResolvedConfig extends Required<Pick<Config, "agents" | "assertions" | "judges" | "defaults">> {
  pricing: PriceTable;
  fixturesDir?: string;
  concurrency: number;
  /** Directory of the config file, or cwd when there is none. */
  rootDir: string;
  path?: string;
}

/** Identity helper that gives you types in a JS or TS config file. */
export function defineConfig(config: Config): Config {
  return config;
}

export function resolveConfig(config: Config = {}, rootDir = process.cwd(), path?: string): ResolvedConfig {
  return {
    agents: config.agents ?? {},
    assertions: config.assertions ?? {},
    judges: config.judges ?? {},
    defaults: config.defaults ?? {},
    pricing: mergePrices(config.pricing),
    ...(config.fixturesDir ? { fixturesDir: resolve(rootDir, config.fixturesDir) } : {}),
    concurrency: config.concurrency ?? 4,
    rootDir,
    ...(path ? { path } : {}),
  };
}

/** Load a config module. With no explicit path, look for the default file names in cwd. */
export async function loadConfig(explicitPath?: string, cwd = process.cwd()): Promise<ResolvedConfig> {
  let path: string | undefined;
  if (explicitPath) {
    path = resolve(cwd, explicitPath);
    if (!existsSync(path)) throw new Error(`config file not found: ${path}`);
  } else {
    path = CONFIG_BASENAMES.map((b) => resolve(cwd, b)).find((p) => existsSync(p));
  }
  if (!path) return resolveConfig({}, cwd);
  const mod = (await import(pathToFileURL(path).href)) as { default?: Config | (() => Config | Promise<Config>) };
  const exported = mod.default;
  const config = typeof exported === "function" ? await exported() : (exported ?? {});
  return resolveConfig(config, dirname(path), path);
}
