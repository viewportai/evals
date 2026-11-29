import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NO_BUNDLE_HINT, shippedBundle } from "../../src/cli/ui.js";

/** A fake installed package: package.json at the root, the CLI chunk two levels down. */
function pkg(withViewer: boolean): { root: string; cliDir: string } {
  const root = mkdtempSync(join(tmpdir(), "viewport-evals-ui-"));
  writeFileSync(join(root, "package.json"), "{}");
  const cliDir = join(root, "dist", "cli");
  mkdirSync(cliDir, { recursive: true });
  if (withViewer) {
    mkdirSync(join(root, "viewer"));
    writeFileSync(join(root, "viewer", "index.html"), "<!doctype html>");
  }
  return { root, cliDir };
}

describe("shippedBundle", () => {
  it("finds viewer/ next to the nearest package.json", () => {
    const { root, cliDir } = pkg(true);
    expect(shippedBundle(cliDir)).toBe(join(root, "viewer"));
    expect(shippedBundle(root)).toBe(join(root, "viewer"));
  });

  it("is undefined when the package ships no viewer, and stops at the nearest package.json", () => {
    const outer = pkg(true);
    const inner = join(outer.root, "nested");
    mkdirSync(join(inner, "dist"), { recursive: true });
    writeFileSync(join(inner, "package.json"), "{}");
    expect(shippedBundle(join(inner, "dist"))).toBeUndefined();
    expect(shippedBundle(pkg(false).cliDir)).toBeUndefined();
  });

  it("defaults to this package's own viewer/ when built", () => {
    const found = shippedBundle();
    if (found !== undefined) expect(found).toBe(join(import.meta.dirname, "..", "..", "viewer"));
  });

  it("says how to build the bundle or pass one (dogfood finding 11: a git install has no bundle)", () => {
    expect(NO_BUNDLE_HINT).toContain("make build-dist");
    expect(NO_BUNDLE_HINT).toContain("cd viewer && corepack pnpm run build && node ../scripts/copy-viewer.mjs");
    expect(NO_BUNDLE_HINT).toContain("viewport-evals ui --bundle <dir>");
    expect(NO_BUNDLE_HINT.endsWith(")\n")).toBe(true);
    expect(NO_BUNDLE_HINT.split("\n")).toHaveLength(4);
  });
});
