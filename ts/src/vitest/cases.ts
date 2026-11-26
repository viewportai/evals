/**
 * `@viewportai/evals/vitest/cases`: run YAML cases as vitest tests.
 *
 * ```ts
 * // evals.test.ts
 * import { describeCases } from "@viewportai/evals/vitest/cases";
 * describeCases("evals/**\/*.yaml");
 * ```
 *
 * Cases are collected synchronously (one vitest test per case, named by id, skips as skips); the agent comes from
 * `viewport.config.ts` unless given here. A failing case fails its test with the same messages as the CLI.
 */
import { beforeAll, describe, test } from "vitest";
import { loadCasesSync } from "../case/files.js";
import { type EvalsConfig, loadConfig, type ResolvedConfig, resolveConfig } from "../config.js";
import { msg } from "../messages.js";
import { type Mode, runCase, type Verdict } from "../run/runner.js";
import type { UserTurn } from "../simulate.js";

export interface DescribeCasesOptions {
  /** Use this config instead of loading `viewport.config.*`. */
  config?: EvalsConfig;
  /** Explicit config file path. */
  configPath?: string;
  /** Base directory for the glob and config lookup. Default: the working directory. */
  cwd?: string;
  mode?: Mode;
  /** Suite name. Default: `viewport evals`. */
  name?: string;
  /** A simulated user writing the turns after each case's own (`RunOptions.user`). */
  user?: UserTurn;
  /** Most user turns with `user`. Default 10. */
  maxTurns?: number;
}

/** Why a verdict fails a test, or undefined when it passes. */
export function verdictFailure(v: Verdict): string | undefined {
  if (v.status === "pass" || v.status === "xfail" || v.status === "skip") return undefined;
  if (v.status === "error")
    return `${v.error?.code ?? "error"}: ${v.error?.message ?? "the case could not be evaluated"}`;
  if (v.status === "xpass") return `expected to fail${v.reason ? ` (${v.reason})` : ""}, but it passed`;
  const lines = [msg("verdict.runs_summary", { passes: v.passes, total: v.total, required: v.required })];
  for (const [i, r] of v.runs.entries()) {
    for (const a of r.assertions)
      if (!a.passed) lines.push(`${v.runs.length > 1 ? `run ${i + 1} ` : ""}${a.name}: ${a.message}`);
  }
  return lines.join("\n");
}

export function describeCases(
  globs: string | readonly string[] = "evals/**/*.yaml",
  options: DescribeCasesOptions = {},
): void {
  const cwd = options.cwd ?? process.cwd();
  const cases = loadCasesSync(globs, { cwd });
  describe(options.name ?? "viewport evals", () => {
    let config: ResolvedConfig;
    beforeAll(async () => {
      config = options.config ? resolveConfig(options.config, cwd) : await loadConfig(options.configPath, { cwd });
    });
    for (const lc of cases) {
      const c = lc.case;
      if (c.skip) {
        test.skip(c.id, () => {});
        continue;
      }
      test(c.id, async () => {
        const v = await runCase(lc, {
          config,
          ...(options.mode ? { mode: options.mode } : {}),
          ...(options.user ? { user: options.user } : {}),
          ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
        });
        const failure = verdictFailure(v);
        if (failure !== undefined) throw new Error(failure);
      });
    }
  });
}
