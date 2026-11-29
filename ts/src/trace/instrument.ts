/**
 * Framework auto-instrumentation (DESIGN 9). `instrument("auto")` installs every adapter whose framework is
 * importable and whose hook is additive and global-safe. Adapters that patch a client class are never automatic.
 * Each auto adapter module exports `autoInstrument(): void | Promise<void>` (idempotent); a missing SDK is skipped
 * silently, so installing Viewport Evals never requires any framework.
 */

import { createRequire } from "node:module";
import { join } from "node:path";

/** Slugs whose adapters install themselves when their framework is present. */
export const AUTO_INSTRUMENT: readonly string[] = ["langgraph", "openai-agents", "ai-sdk"];

type AdapterModule = {
  autoInstrument?: () => void | Promise<void>;
  /** Framework hooks held in async-local state must be entered in the agent's own execution scope. */
  enterTrace?: () => void;
};
type Loader = () => Promise<AdapterModule>;

/**
 * Adapters load through the package's own exports (`@viewportai/evals/<slug>`), which resolves identically from
 * source and from the bundle. The specifier is computed so bundlers leave it alone.
 */
const PACKAGE = "@viewportai/evals";
const selfLoader =
  (slug: string): Loader =>
  () =>
    import(`${PACKAGE}/${slug}`) as Promise<AdapterModule>;
const LOADERS: Readonly<Record<string, Loader>> = Object.fromEntries(AUTO_INSTRUMENT.map((s) => [s, selfLoader(s)]));

const KEY = Symbol.for("viewportai.evals.instrumented");
const SCOPES = Symbol.for("viewportai.evals.instrumentation-scopes");
const scopes = (): Map<string, () => void> => {
  const g = globalThis as { [SCOPES]?: Map<string, () => void> };
  g[SCOPES] ??= new Map();
  return g[SCOPES];
};
type Registry = Map<string, Promise<boolean>>;
const registry = (): Registry => {
  const g = globalThis as { [KEY]?: Registry };
  g[KEY] ??= new Map();
  return g[KEY];
};

/** The package whose presence means the user runs that framework. */
const FRAMEWORKS: Readonly<Record<string, string>> = {
  langgraph: "@langchain/core",
  "openai-agents": "@openai/agents",
  "ai-sdk": "ai",
};

/** Resolvable from `base`. A package whose `exports` hide `./package.json` (`@openai/agents`) is still there. */
function resolves(base: string, pkg: string): boolean {
  try {
    createRequire(base).resolve(`${pkg}/package.json`);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
  }
}

function installed(pkg: string): boolean {
  return resolves(join(process.cwd(), "noop.js"), pkg) || resolves(import.meta.url, pkg);
}

/** What to install: `"auto"` / `true` (default), `false` / `"none"`, or a list of slugs. */
export type InstrumentOption = "auto" | "none" | boolean | readonly string[];

/**
 * Install adapters. Runs each adapter at most once per process (shared across duplicate copies of this package).
 * Resolves to the slugs that are active.
 */
export async function instrument(
  option: InstrumentOption = "auto",
  loaders: Readonly<Record<string, Loader>> = LOADERS,
): Promise<string[]> {
  if (option === false || option === "none") return [];
  const slugs = option === true || option === "auto" ? AUTO_INSTRUMENT : option;
  const reg = registry();
  const active: string[] = [];
  for (const slug of slugs) {
    let done = reg.get(slug);
    if (done === undefined) {
      const load = loaders[slug];
      done = (async () => {
        if (!load) return false;
        const framework = FRAMEWORKS[slug];
        if (framework !== undefined && !installed(framework)) return false; // nothing to capture, nothing to say
        try {
          const mod = await load();
          if (typeof mod.autoInstrument !== "function") return false;
          await mod.autoInstrument();
          if (mod.enterTrace) scopes().set(slug, mod.enterTrace);
          return true;
        } catch (err) {
          // The framework is there but its adapter did not install, so this run would capture nothing.
          process.emitWarning(
            `viewport-evals: ${framework ?? slug} is installed but its capture adapter failed to install (${err instanceof Error ? err.message : String(err)}); this run will not capture ${slug} events`,
            { code: "VIEWPORT_EVALS_INSTRUMENT" },
          );
          return false;
        }
      })();
      reg.set(slug, done);
    }
    if (await done) active.push(slug);
  }
  return active;
}

/** Enter async-local hooks synchronously with the agent, after asynchronous module loading has finished. */
export function withInstrumentation<T>(active: readonly string[], fn: () => T): T {
  for (const slug of active) scopes().get(slug)?.();
  return fn();
}

/** Forget what was installed (tests). */
export const resetInstrumentation = (): void => {
  registry().clear();
  scopes().clear();
};
