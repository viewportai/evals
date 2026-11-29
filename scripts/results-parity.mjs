// Cross-language results parity (DESIGN 20.7, 20.10 item 9). Runs the same scripted suite through the TypeScript
// CLI (ts/src, loaded with jiti, no build needed) and the Python CLI (`uv run --project python viewport-evals`) into
// two temp projects, then fails unless every verdict.json, attempt-<n>.world.json and attempt-<n>.invariants.json
// is byte-identical (run.json, report.json, indexes and trajectories carry timing and random ids, so they differ).
//
//   node scripts/results-parity.mjs           both languages; exits 0 with a notice when uv or python is missing
//   node scripts/results-parity.mjs --keep    keep the temp projects and print where they are
//   node scripts/results-parity.mjs --strict  fail (instead of skipping) when the Python toolchain is missing
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));

const SUITE = `defaults:
  expect:
    invariants:
      - name: one refund per order
        each: { tool: issue_refund }
        limit: { max: 1, by: $.args.order_id }
      - name: never delete
        never: { tool: delete_account }
cases:
  - id: refund-once
    tags: [golden]
    input: "r:A-1"
    world: { shop: {} }
    expect:
      tools: [issue_refund]
      output: { contains: A-1 }
      world: { shop: { changed: ["$.refunds['A-1-0']"] } }
  - id: refund-twice
    description: the agent refunds the same order twice
    input: "r:A-1 r:A-1"
    world: { shop: { seed: { open: false } } }
    runs: 2
    pass_threshold: 0.5
  - id: no-world
    input: hello
    allow_empty: true
  - id: budget
    input: "r:B-2 d:acct"
    expect:
      model_calls: { max: 1 }
      budget: { tokens: 10 }
  - id: skipped
    input: x
    skip: not today
  - id: secret
    description: a key in the output and a tool argument is masked in every results file, in live mode too
    input: "s:sk-a1B2c3D4e5F6g7H8i9J0k1L2"
    expect:
      output: { contains: nothing }
`;
const SECRET = "sk-a1B2c3D4e5F6g7H8i9J0k1L2";

// The same agent in both languages: a whole trajectory from the prompt. r:<order> refunds (with the world change
// it made), d:<x> deletes an account.
const TS_CONFIG = `import { defineWorld } from ${JSON.stringify(pathToFileURL(join(root, "ts/src/index.ts")).href)};
const T = "https://getviewport.com/schemas/trajectory/v1.json";
export default {
  evals: {
    agent: ({ prompt }) => {
      const words = prompt.split(" ");
      const events = [{ type: "model_call", model: "toy", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.001 } }];
      words.forEach((w, i) => {
        if (w.startsWith("r:")) {
          const order = w.slice(2);
          events.push({ id: "evt_call_" + i, type: "tool_call", tool_name: "issue_refund", args: { order_id: order } });
          events.push({
            id: "evt_world_" + i, type: "world_change", parent_id: "evt_call_" + i, world: "shop",
            changes: [{ op: "add", path: "$.refunds['" + order + "-" + i + "']", after: { order_id: order, amount: 1.5 } }],
          });
        } else if (w.startsWith("d:")) {
          events.push({ id: "evt_del_" + i, type: "tool_call", tool_name: "delete_account", args: { id: w.slice(2) } });
        } else if (w.startsWith("s:")) {
          events.push({ id: "evt_key_" + i, type: "tool_call", tool_name: "lookup", args: { api_key: w.slice(2) } });
        }
      });
      return { $schema: T, output: "done " + prompt, events };
    },
    worlds: { shop: defineWorld({ name: "shop", state: { refunds: {}, open: true } }) },
    pricing: { toy: { input: 1, output: 1 } },
  },
};
`;

const PY_AGENT = `T = "https://getviewport.com/schemas/trajectory/v1.json"


def run(prompt: str) -> dict:
    events = [{"type": "model_call", "model": "toy", "usage": {"input_tokens": 10, "output_tokens": 5, "cost_usd": 0.001}}]
    for i, w in enumerate(prompt.split(" ")):
        if w.startswith("r:"):
            order = w[2:]
            events.append({"id": f"evt_call_{i}", "type": "tool_call", "tool_name": "issue_refund", "args": {"order_id": order}})
            events.append({
                "id": f"evt_world_{i}", "type": "world_change", "parent_id": f"evt_call_{i}", "world": "shop",
                "changes": [{"op": "add", "path": f"$.refunds['{order}-{i}']", "after": {"order_id": order, "amount": 1.5}}],
            })
        elif w.startswith("d:"):
            events.append({"id": f"evt_del_{i}", "type": "tool_call", "tool_name": "delete_account", "args": {"id": w[2:]}})
        elif w.startswith("s:"):
            events.append({"id": f"evt_key_{i}", "type": "tool_call", "tool_name": "lookup", "args": {"api_key": w[2:]}})
    return {"$schema": T, "output": "done " + prompt, "events": events}
`;
const PY_WORLD = `from viewportai.evals import world

shop = world("shop", state={"refunds": {}, "open": True})
`;
const PY_PROJECT = `[tool.viewport.evals]
agent = "parity_agent:run"
worlds = { shop = "parity_world:shop" }
pricing = { toy = { input = 1, output = 1 } }
`;

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "vpe-parity-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function run(cmd, argv, cwd, env = {}) {
  const r = spawnSync(cmd, argv, { cwd, encoding: "utf8", env: { ...process.env, CI: "false", ...env } });
  return { code: r.status, out: r.stdout ?? "", err: `${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
}

const pythonOk = run("uv", ["run", "--project", join(root, "python"), "python", "-c", "import viewportai.evals"], root);
if (pythonOk.code !== 0) {
  const msg = `results-parity: python toolchain unavailable (uv run failed), skipping\n${pythonOk.err.trim()}`;
  if (args.has("--strict")) {
    console.error(msg);
    process.exit(1);
  }
  console.log(msg);
  process.exit(0);
}

const tsDir = project({ "viewport.config.ts": TS_CONFIG, "evals/suite.yaml": SUITE });
const pyDir = project({
  "pyproject.toml": PY_PROJECT,
  "parity_agent.py": PY_AGENT,
  "parity_world.py": PY_WORLD,
  "evals/suite.yaml": SUITE,
});

const require = createRequire(join(root, "ts", "package.json"));
const jiti = pathToFileURL(require.resolve("jiti")).href;
const tsMain = pathToFileURL(join(root, "ts/src/cli/main.ts")).href;
const tsEntry = `const { createJiti } = await import(${JSON.stringify(jiti)});
const { main } = await createJiti(${JSON.stringify(tsMain)}).import(${JSON.stringify(tsMain)});
process.exitCode = await main(process.argv.slice(1));`;
const runArgs = ["run", "--mode", "live", "--results", "--concurrency", "1"];
const ts = run(process.execPath, ["--input-type=module", "-e", tsEntry, ...runArgs], tsDir);
const py = run("uv", ["run", "--project", join(root, "python"), "viewport-evals", ...runArgs], pyDir);

let failures = 0;
const fail = (what) => {
  failures++;
  console.error(`FAIL ${what}`);
};
if (ts.code !== py.code) fail(`exit codes differ: typescript ${ts.code}, python ${py.code}\n${ts.err}\n${py.err}`);
if (ts.code !== 1)
  fail(`expected exit 1 (refund-twice and budget fail), typescript gave ${ts.code}\n${ts.out}${ts.err}`);

/** Every byte-identical file of the single run under <dir>/.viewport/evals/runs, keyed by its path in the run. */
function files(dir) {
  const runs = join(dir, ".viewport/evals/runs");
  const ids = readdirSync(runs).filter((n) => n.startsWith("evr_"));
  if (ids.length !== 1) throw new Error(`${runs}: expected one run, found ${ids.length}`);
  const out = new Map();
  const casesDir = join(runs, ids[0], "cases");
  for (const c of readdirSync(casesDir).sort()) {
    for (const f of readdirSync(join(casesDir, c)).sort()) {
      if (f === "verdict.json" || /^attempt-\d+\.(world|invariants|diff)\.json$/.test(f))
        out.set(`cases/${c}/${f}`, readFileSync(join(casesDir, c, f), "utf8"));
    }
  }
  return out;
}

/** Every file under the results directory that holds the raw key (masking runs in live mode too). */
function leaks(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (readFileSync(p, "utf8").includes(SECRET)) out.push(relative(dir, p));
    }
  };
  walk(join(dir, ".viewport"));
  return out;
}
for (const [lang, dir] of [
  ["typescript", tsDir],
  ["python", pyDir],
])
  for (const leak of leaks(dir)) fail(`${lang}: ${leak} holds an unmasked key`);

const a = files(tsDir);
const b = files(pyDir);
for (const [path, text] of a) {
  const other = b.get(path);
  if (other === undefined) fail(`${path}: only in typescript`);
  else if (other !== text) fail(`${path} differs\n--- typescript\n${text}+++ python\n${other}`);
  b.delete(path);
}
for (const path of b.keys()) fail(`${path}: only in python`);
const kinds = [...a.keys()].map((p) =>
  p
    .split("/")
    .pop()
    .replace(/^attempt-\d+\./, ""),
);
for (const kind of ["verdict.json", "world.json", "invariants.json"])
  if (!kinds.includes(kind)) fail(`no ${kind} was compared; the suite no longer exercises it`);

if (args.has("--keep")) console.log(`kept: typescript ${tsDir}\n      python     ${pyDir}`);
else for (const d of [tsDir, pyDir]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

if (failures) {
  console.error(`results-parity: ${failures} difference(s)`);
  process.exit(1);
}
console.log(
  `results-parity: ${a.size} files byte-identical (typescript + python): ${[...a.keys()].map((p) => relative("cases", p)).join(", ")}`,
);
