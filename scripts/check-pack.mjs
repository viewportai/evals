// Proves the published shape works: pack @viewportai/evals (and the unpublished @viewportai/core it needs), install
// both tarballs into a throwaway project with pnpm's shared store, and run `npx @viewportai/evals --help`. The single
// bin `viewport-evals` must resolve. The temp project is deleted afterwards. Usage: node scripts/check-pack.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "viewport-evals-pack-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const pack = (dir) => {
  run("corepack", ["pnpm", "pack", "--pack-destination", tmp], dir);
};
try {
  pack(join(root, "..", "core", "ts"));
  pack(join(root, "ts"));
  const tgz = readdirSync(tmp).filter((f) => f.endsWith(".tgz"));
  const core = tgz.find((f) => f.includes("core"));
  const evals = tgz.find((f) => f.includes("evals"));
  if (!core || !evals) throw new Error(`pack failed: ${tgz.join(", ")}`);
  writeFileSync(
    join(tmp, "package.json"),
    JSON.stringify({
      name: "pack-check",
      private: true,
      packageManager: "pnpm@10.34.9",
      type: "module",
      dependencies: { "@viewportai/evals": `file:./${evals}` },
      pnpm: { overrides: { "@viewportai/core": `file:./${core}` } },
    }),
  );
  run("corepack", ["pnpm", "install", "--prefer-offline", "--ignore-workspace"], tmp);
  const help = run("npx", ["--no-install", "@viewportai/evals", "--help"], tmp);
  if (!/viewport-evals/.test(help) || !/\brun\b/.test(help)) throw new Error(`unexpected --help output:\n${help}`);
  console.log("pack-check: npx @viewportai/evals --help resolves the viewport-evals bin from the packed tarball");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
