// Runs every example with no API keys and CI=true (strict replay), the way a new user's CI would.
//
//   examples/ts/<name>/      needs package.json with a "test" script; run with `corepack pnpm run test`
//   examples/python/<name>/  with a pyproject.toml that has [project]: `uv run --project <dir> pytest`. Otherwise
//                            main.py runs on the package's own environment (`uv run --project python`), under pytest when it defines
//                            `test_` functions, else as a script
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
    .filter((n) => !n.startsWith(".") && !n.startsWith("__")) // caches such as .pytest_cache are not examples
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
    command: (dir) => {
      // A pyproject.toml with a [project] table makes the example its own project; one without (config only,
      // such as [tool.viewport.evals]) runs on the package's environment like the rest.
      const pyproject = join(dir, "pyproject.toml");
      if (existsSync(pyproject) && /^\[project\]/m.test(readFileSync(pyproject, "utf8")))
        return { cmd: "uv", args: ["run", "--project", dir, "pytest", "-q"] };
      const main = join(dir, "main.py");
      if (!existsSync(main)) return { error: "no pyproject.toml or main.py" };
      const project = join(root, "python");
      return /^(async )?def test_/m.test(readFileSync(main, "utf8"))
        ? {
            cmd: "uv",
            args: ["run", "--project", project, "pytest", "-q", "-p", "viewport_evals", "-o", "addopts=", "main.py"],
          }
        : { cmd: "uv", args: ["run", "--project", project, "python", "main.py"] };
    },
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
