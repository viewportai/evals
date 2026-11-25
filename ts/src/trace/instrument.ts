/**
 * Framework auto-instrumentation (DESIGN 9). `instrument("auto")` installs every adapter whose framework is
 * importable and whose hook is additive and global-safe. Adapters that patch a client class are never automatic.
 * Each auto adapter module exports `autoInstrument(): void | Promise<void>` (idempotent); a missing SDK is skipped
 * silently, so installing Viewport Evals never requires any framework.
 */

/** Slugs whose adapters install themselves when their framework is present. */
export const AUTO_INSTRUMENT: readonly string[] = ["langgraph", "openai-agents", "ai-sdk"];

type AdapterModule = { autoInstrument?: () => void | Promise<void> };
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
type Registry = Map<string, Promise<boolean>>;
const registry = (): Registry => {
  const g = globalThis as { [KEY]?: Registry };
  g[KEY] ??= new Map();
  return g[KEY];
};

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
        try {
          const mod = await load();
          if (typeof mod.autoInstrument !== "function") return false;
          await mod.autoInstrument();
          return true;
        } catch {
          return false; // the framework is not installed, or the adapter is not built yet
        }
      })();
      reg.set(slug, done);
    }
    if (await done) active.push(slug);
  }
  return active;
}

/** Forget what was installed (tests). */
export const resetInstrumentation = (): void => registry().clear();
