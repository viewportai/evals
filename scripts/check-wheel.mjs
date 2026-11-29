// The built wheel must work as installed, with its pytest11 entry point. Builds viewport-core and
// viewport-evals wheels, installs them into a clean venv inside the repo (python/.wheel-check, deleted afterwards),
// then runs `pytest --version` and a project with one YAML case that the plugin must collect and pass. Last, the
// installed `viewport-evals ui` must serve the shipped viewer (index.html loading /_viewer/) with no --bundle flag.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const work = join(root, "python", ".wheel-check");
const run = (cmd, args, cwd, env = process.env) =>
  execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// Retried: on Windows a directory stays busy for a moment after the last process using it exits.
const removeWork = () => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

removeWork();
mkdirSync(join(work, "dist"), { recursive: true });
try {
  run("uv", ["build", "--wheel", "--out-dir", join(work, "dist")], join(root, "..", "core", "python"));
  run("uv", ["build", "--wheel", "--out-dir", join(work, "dist")], join(root, "python"));
  const wheels = readdirSync(join(work, "dist"))
    .filter((f) => f.endsWith(".whl"))
    .map((f) => join(work, "dist", f));
  run("uv", ["venv", "--quiet", join(work, "venv")], work);
  const py = join(work, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  run("uv", ["pip", "install", "--quiet", "--python", py, ...wheels, "pytest"], work);

  const project = join(work, "project");
  mkdirSync(join(project, "evals"), { recursive: true });
  writeFileSync(
    join(project, "pyproject.toml"),
    '[tool.pytest.ini_options]\n\n[tool.viewport.evals]\nagent = "agent:run"\n',
  );
  writeFileSync(join(project, "agent.py"), 'def run(prompt: str) -> str:\n    return f"echo: {prompt}"\n');
  writeFileSync(
    join(project, "evals", "echo.yaml"),
    'input: "hello"\nallow_empty: true\nexpect:\n  output: { contains: "echo: hello" }\n',
  );
  const env = { ...process.env, PYTHONPATH: project };
  // auto mode: the agent makes no model calls, so the first run writes its fixture locally. CI=false wins over a CI
  // system's own variables (GITHUB_ACTIONS and friends), which would otherwise mean strict replay.
  env.CI = "false";
  const version = run(py, ["-m", "pytest", "--version"], project, env);
  const out = run(py, ["-m", "pytest", "-q", "evals"], project, env);
  if (!/1 passed/.test(out)) throw new Error(`expected the YAML case to be collected and pass:\n${out}`);
  const bin = join(work, "venv", process.platform === "win32" ? "Scripts/viewport-evals.exe" : "bin/viewport-evals");
  const page = await serveIndex(bin, join(project, ".viewport", "evals", "runs"), project);
  if (!page.includes("/_viewer/")) throw new Error(`viewport-evals ui did not serve the viewer bundle:\n${page}`);
  console.log(
    `check-wheel: ${version.trim()}; installed wheel collected and passed evals/echo.yaml; ui serves the viewer`,
  );
} finally {
  removeWork();
}

/** Start `viewport-evals ui <dir> --port 0`, fetch `/` once it prints its URL, stop it, and return the page. */
async function serveIndex(bin, dir, cwd) {
  mkdirSync(dir, { recursive: true });
  const child = spawn(bin, ["ui", dir, "--port", "0"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const url = await new Promise((done, fail) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => fail(new Error(`viewport-evals ui printed no URL:\n${out}${err}`)), 60_000); // backstop only: ui prints its URL right after binding
      child.stdout.on("data", (c) => {
        out += c;
        const m = /http:\/\/127\.0\.0\.1:\d+\//.exec(out);
        if (m) {
          clearTimeout(timer);
          done(m[0]);
        }
      });
      child.stderr.on("data", (c) => {
        err += c;
      });
      child.on("exit", (code) => fail(new Error(`viewport-evals ui exited ${code}:\n${out}${err}`)));
    });
    const res = await fetch(url);
    if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
    return await res.text();
  } finally {
    await stop(child);
  }
}

/**
 * Stop `child` and wait until it has exited. On Windows `viewport-evals.exe` is a launcher whose python.exe child
 * outlives `child.kill()` and keeps the project directory busy, so the whole tree is killed with taskkill.
 */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      child.kill(); // already gone, or taskkill unavailable
    }
  } else {
    child.kill();
  }
  await exited;
}
