// Regenerates the README visuals in docs/assets/ from the real software at the current checkout.
//
// 1. Copies the demo project (scripts/visuals/campaign-agent) to /tmp/demo/campaign-agent, linked to the built
//    package (ts/dist, so run `make build-dist` first), and runs `viewport-evals run` there in a neutral
//    environment (HOME=/tmp/demo, USER=demo) to write a results directory with a failing invariant.
// 2. Serves it with `viewport-evals ui --port 0` and screenshots the failing case's timeline, the offending step
//    selected, in light and dark, with Playwright driving system Chrome (channel "chrome").
// 3. Records docs/assets/cli-run.tape with vhs.
//
// Needs Google Chrome, vhs, gifsicle and pngquant. playwright-core is not a workspace dependency: set
// PLAYWRIGHT_CORE to a directory that has it installed, or the script installs it into /tmp/demo/.tools.
//
// Usage: node scripts/capture-visuals.mjs [--keep]   (--keep leaves /tmp/demo in place)
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = join(import.meta.dirname, "..");
const assets = join(root, "docs", "assets");
const home = "/tmp/demo";
const demo = join(home, "campaign-agent");
const cli = join(root, "ts", "dist", "cli", "bin.js");
const keep = process.argv.includes("--keep");

if (!existsSync(cli)) {
  console.error("ts/dist is missing: run `make build-dist` first");
  process.exit(1);
}

// A neutral shell: no real home, user, tokens or CI flags.
const env = {
  PATH: process.env.PATH,
  HOME: home,
  USER: "demo",
  LOGNAME: "demo",
  TERM: "xterm-256color",
  LANG: "en_US.UTF-8",
  BASH_SILENCE_DEPRECATION_WARNING: "1",
};

// 1. The demo project and its results.
rmSync(demo, { recursive: true, force: true });
cpSync(join(root, "scripts", "visuals", "campaign-agent"), demo, { recursive: true });
const nm = join(demo, "node_modules");
mkdirSync(join(nm, "@viewportai"), { recursive: true });
mkdirSync(join(nm, ".bin"), { recursive: true });
symlinkSync(join(root, "ts"), join(nm, "@viewportai", "evals"), "dir");
const exampleModules = join(root, "examples", "ts", "approval-gate", "node_modules");
for (const dep of ["ai", "zod"])
  symlinkSync(resolve(exampleModules, readlinkSync(join(exampleModules, dep))), join(nm, dep), "dir");
symlinkSync(cli, join(nm, ".bin", "viewport-evals"));
writeFileSync(join(demo, "package.json"), '{ "private": true, "type": "module" }\n');

try {
  execFileSync(process.execPath, [cli, "run", "--results"], { cwd: demo, env, stdio: "inherit" });
  throw new Error("the demo case passed; it should fail on its invariant");
} catch (err) {
  if (err.status !== 1) throw err;
}

// 2. The viewer, light and dark.
const loadPlaywright = () => {
  const dir = process.env.PLAYWRIGHT_CORE ?? join(home, ".tools");
  const req = createRequire(join(dir, "noop.js"));
  try {
    return req("playwright-core");
  } catch {
    if (process.env.PLAYWRIGHT_CORE) throw new Error(`playwright-core not found in ${dir}`);
    execFileSync("npm", ["install", "--silent", "--no-audit", "--no-fund", "--prefix", dir, "playwright-core@1.49.1"], {
      stdio: "inherit",
    });
    return req("playwright-core");
  }
};
const { chromium } = loadPlaywright();

const ui = spawn(process.execPath, [cli, "ui", ".viewport/evals/runs", "--port", "0"], { cwd: demo, env });
try {
  const base = await new Promise((ok, fail) => {
    let out = "";
    ui.stdout.on("data", (d) => {
      out += d;
      const m = /http:\/\/127\.0\.0\.1:\d+\//.exec(out);
      if (m) ok(m[0]);
    });
    ui.on("exit", (code) => fail(new Error(`viewport-evals ui exited with ${code}`)));
  });
  const runs = await (await fetch(`${base}results/index.json`)).json();
  const run = runs.items[0].id;
  const browser = await chromium.launch({ channel: "chrome" });
  for (const colorScheme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme, deviceScaleFactor: 2 });
    // ?event=5 selects the step that broke the invariant; collapse its detail panel so the whole run fits.
    await page.goto(`${base}runs/${run}/cases/spring-campaign?tab=timeline&event=5`);
    await page.locator("[data-row-button][aria-expanded=true]").click();
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.activeElement?.blur());
    await page.waitForTimeout(300);
    // Crop below the timeline: the last row's bottom plus the card's padding.
    const bottom = await page
      .locator("[data-row-button]")
      .last()
      .evaluate((el) => el.getBoundingClientRect().bottom + window.scrollY);
    const file = join(assets, `viewer-failing-case-${colorScheme}.png`);
    await page.screenshot({ path: file, clip: { x: 0, y: 0, width: 1280, height: Math.ceil(bottom) + 48 } });
    execFileSync("pngquant", ["--force", "--skip-if-larger", "--quality", "80-95", "--ext", ".png", file]);
    await page.close();
  }
  await browser.close();
} finally {
  ui.kill();
}

// 3. The CLI GIF.
execFileSync("vhs", [join("docs", "assets", "cli-run.tape")], { cwd: root, env, stdio: "inherit" });
execFileSync("gifsicle", ["-O3", "--batch", join(assets, "cli-run.gif")]);

if (!keep) rmSync(home, { recursive: true, force: true });
console.log("wrote docs/assets/viewer-failing-case-{light,dark}.png and docs/assets/cli-run.gif");
