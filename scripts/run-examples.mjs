// Runs every example with no API keys and CI=true (strict replay), the way a new user's CI would.
//
//   examples/ts/<name>/      needs package.json with a "test" script; run with `corepack pnpm run test`
//   examples/python/<name>/  needs pyproject.toml; run with `uv run --project <dir> pytest`
//
// Usage: node scripts/run-examples.mjs [--allow-missing] [name...]
//   --allow-missing  skip a language whose toolchain (pnpm via corepack, uv) is not installed, instead of failing
//   name...          only these examples (directory names)
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const allowMissing = args.includes("--allow-missing");
const only = args.filter((a) => !a.startsWith("--"));

/** The environment examples run in: no provider keys, CI on, no color noise. */
function exampleEnv() {
  const env = { ...process.env, CI: "true", NO_COLOR: "1" };
  for (const key of Object.keys(env)) if (/_API_KEY$|^ANTHROPIC_|^OPENAI_/.test(key)) delete env[key];
  return env;
}

const dirs = (lang) => {
  const base = join(root, "examples", lang);
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .map((n) => join(base, n))
    .filter((p) => statSync(p).isDirectory() && (only.length === 0 || only.includes(p.split(/[\\/]/).pop())))
    .sort();
};

const has = (cmd, versionArgs) =>
  spawnSync(cmd, versionArgs, { stdio: "ignore", shell: process.platform === "win32" }).status === 0;

const languages = [
  {
    name: "ts",
    toolchain: () => has("corepack", ["pnpm", "--version"]),
    command: (dir) => {
      const pkg = join(dir, "package.json");
      if (!existsSync(pkg)) return { error: "no package.json" };
      const scripts = JSON.parse(readFileSync(pkg, "utf8")).scripts ?? {};
      if (!scripts.test) return { error: 'package.json has no "test" script' };
      return { cmd: "corepack", args: ["pnpm", "run", "test"] };
    },
  },
  {
    name: "python",
    toolchain: () => has("uv", ["--version"]),
    command: (dir) =>
      existsSync(join(dir, "pyproject.toml"))
        ? { cmd: "uv", args: ["run", "--project", dir, "pytest", "-q"] }
        : { error: "no pyproject.toml" },
  },
];

const results = [];
for (const lang of languages) {
  const examples = dirs(lang.name);
  if (examples.length === 0) continue;
  if (!lang.toolchain()) {
    const status = allowMissing ? "skipped" : "failed";
    for (const dir of examples) results.push({ dir, status, note: `${lang.name} toolchain not installed` });
    continue;
  }
  for (const dir of examples) {
    const rel = relative(root, dir);
    const c = lang.command(dir);
    if (c.error) {
      results.push({ dir, status: "failed", note: c.error });
      continue;
    }
    process.stdout.write(`\n=== ${rel}: ${c.cmd} ${c.args.join(" ")}\n`);
    const started = Date.now();
    const r = spawnSync(c.cmd, c.args, {
      cwd: dir,
      env: exampleEnv(),
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    results.push({
      dir,
      status: r.status === 0 ? "passed" : "failed",
      note: `${((Date.now() - started) / 1000).toFixed(1)}s`,
    });
  }
}

process.stdout.write("\n");
for (const r of results)
  process.stdout.write(`${r.status.toUpperCase().padEnd(7)} ${relative(root, r.dir)}  ${r.note}\n`);
const failed = results.filter((r) => r.status === "failed").length;
if (results.length === 0) process.stdout.write("no examples found\n");
process.stdout.write(`${results.length - failed} of ${results.length} examples ok\n`);
process.exitCode = failed ? 1 : 0;
