// CR-EVALS-1: the built wheel must work as installed, with its pytest11 entry point. Builds viewport-core and
// viewport-evals wheels, installs them into a clean venv inside the repo (python/.wheel-check, deleted afterwards),
// then runs `pytest --version` and a project with one YAML case that the plugin must collect and pass.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const work = join(root, "python", ".wheel-check");
const run = (cmd, args, cwd, env = process.env) =>
  execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, "dist"), { recursive: true });
try {
  run("uv", ["build", "--wheel", "--out-dir", join(work, "dist")], join(root, "..", "core", "python"));
  run("uv", ["build", "--wheel", "--out-dir", join(work, "dist")], join(root, "python"));
  const wheels = readdirSync(join(work, "dist")).filter((f) => f.endsWith(".whl")).map((f) => join(work, "dist", f));
  run("uv", ["venv", "--quiet", join(work, "venv")], work);
  const py = join(work, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  run("uv", ["pip", "install", "--quiet", "--python", py, ...wheels, "pytest"], work);

  const project = join(work, "project");
  mkdirSync(join(project, "evals"), { recursive: true });
  writeFileSync(join(project, "pyproject.toml"), '[tool.pytest.ini_options]\n\n[tool.viewport.evals]\nagent = "agent:run"\n');
  writeFileSync(join(project, "agent.py"), 'def run(prompt: str) -> str:\n    return f"echo: {prompt}"\n');
  writeFileSync(
    join(project, "evals", "echo.yaml"),
    'input: "hello"\nallow_empty: true\nexpect:\n  output: { contains: "echo: hello" }\n',
  );
  const env = { ...process.env, PYTHONPATH: project };
  delete env.CI; // auto mode: the agent makes no model calls, so the first run writes its fixture locally
  const version = run(py, ["-m", "pytest", "--version"], project, env);
  const out = run(py, ["-m", "pytest", "-q", "evals"], project, env);
  if (!/1 passed/.test(out)) throw new Error(`expected the YAML case to be collected and pass:\n${out}`);
  console.log(`check-wheel: ${version.trim()}; installed wheel collected and passed evals/echo.yaml`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
