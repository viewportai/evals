// Ships the prebuilt viewer (DESIGN 20.7, 20.10): copies viewer/dist/app into the npm package (ts/viewer) and the
// Python package data (python/src/viewportai/evals/results/_viewer). Both copies are gitignored build output.
// Run after `cd viewer && corepack pnpm run build`; `make build` does both. Usage: node scripts/copy-viewer.mjs
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const app = join(root, "viewer", "dist", "app");
if (!existsSync(join(app, "index.html"))) {
  console.error(`copy-viewer: no index.html in ${app}; run \`cd viewer && corepack pnpm run build\` first`);
  process.exit(1);
}
for (const target of [
  join(root, "ts", "viewer"),
  join(root, "python", "src", "viewportai", "evals", "results", "_viewer"),
]) {
  rmSync(target, { recursive: true, force: true });
  cpSync(app, target, { recursive: true });
  console.log(`copy-viewer: ${app} -> ${target}`);
}
