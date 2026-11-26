/**
 * `@viewportai/evals/vitest`: add it to `setupFiles` in vitest.config.ts. Registers the trajectory matchers and
 * gives every test its own fixture (`<test dir>/__fixtures__/<test file stem>/<test name>.fixture.json`), so
 * `trace()` inside a test records once and replays after.
 */
import { basename, dirname, join } from "node:path";
import { beforeEach, expect } from "vitest";
import { toPosix } from "../paths.js";
import { resetRunIndexes, setTraceFixtureResolver, slug } from "../trace/context.js";
import { type ViewportMatchers, viewportMatchers } from "./matchers.js";

expect.extend(viewportMatchers);

setTraceFixtureResolver(() => {
  const { testPath, currentTestName } = expect.getState();
  if (!testPath || !currentTestName) return undefined;
  const stem = basename(testPath).replace(/\.[cm]?[jt]sx?$/, "");
  const id = slug(currentTestName);
  return { path: toPosix(join(dirname(testPath), "__fixtures__", stem, `${id}.fixture.json`)), id };
});

beforeEach(() => resetRunIndexes());

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> extends ViewportMatchers<R> {}
}

export type { ViewportMatchers };
