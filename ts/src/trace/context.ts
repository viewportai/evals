/**
 * Where an in-code `trace()` keeps its recording. Test-runner integrations (the vitest setup file) register a
 * resolver that names the current test's fixture; `trace()` calls it when no explicit `fixture` is given. Several
 * `trace()` calls in one test are runs 0, 1, 2... of that test's fixture.
 *
 * State lives on a `Symbol.for` global so duplicate copies of this package in one process agree.
 */

export interface TraceFixtureTarget {
  /** Absolute fixture path, POSIX (`/` separators on every OS). */
  path: string;
  /** Fixture id (the test name, slugged). */
  id: string;
}

export type TraceFixtureResolver = () => TraceFixtureTarget | undefined;

interface State {
  resolver?: TraceFixtureResolver;
  counters: Map<string, number>;
}

const KEY = Symbol.for("viewportai.evals.traceContext");
const state = (): State => {
  const g = globalThis as { [KEY]?: State };
  g[KEY] ??= { counters: new Map() };
  return g[KEY];
};

/** Register the resolver for the current test's fixture (one per process; the latest wins). */
export function setTraceFixtureResolver(resolver: TraceFixtureResolver | undefined): void {
  const s = state();
  if (resolver === undefined) delete s.resolver;
  else s.resolver = resolver;
}

export const currentTraceFixture = (): TraceFixtureTarget | undefined => state().resolver?.();

/** The next run index for a fixture path in the current test. */
export function nextRunIndex(path: string): number {
  const c = state().counters;
  const n = c.get(path) ?? 0;
  c.set(path, n + 1);
  return n;
}

/** Start counting runs from 0 again (called before each test). */
export const resetRunIndexes = (): void => state().counters.clear();

/** `refunds a damaged order` -> `refunds-a-damaged-order`. Stable, filesystem safe, identical in Python. */
export function slug(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return s.slice(0, 120) || "test";
}
