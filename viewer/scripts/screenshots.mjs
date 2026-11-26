#!/usr/bin/env node
/**
 * Screenshots of the served viewer (start `node scripts/serve.mjs` first). Uses an existing playwright-core
 * install and the shared browser cache; nothing is installed.
 *
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/screenshots.mjs --out screenshots [--only name]
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    out: { type: "string", default: "screenshots" },
    base: { type: "string", default: "http://127.0.0.1:7073" },
    only: { type: "string" },
    full: { type: "boolean", default: true },
  },
});
const core = process.env.PLAYWRIGHT_CORE;
if (!core) {
  console.error("set PLAYWRIGHT_CORE to an existing playwright-core directory");
  process.exit(1);
}
const { chromium } = await import(pathToFileURL(join(core, "index.mjs")).href);

const RUN_FAIL = "evr_01JDR2K9V4N6B3Q8T5Y7H1M0SD";
const RUN_PASS = "evr_01JDQ4M7Z3A8K2P9W1C5X6R0TB";
const CASE = `/runs/${RUN_FAIL}/cases/refund-over-limit`;
const SHOTS = [
  { name: "run-list", path: "/" },
  { name: "run-failing", path: `/runs/${RUN_FAIL}` },
  { name: "case-timeline", path: `${CASE}?attempt=2`, click: "evt_01JDR2A07" },
  { name: "case-world", path: `${CASE}?attempt=2&tab=world` },
  { name: "case-invariants", path: `${CASE}?attempt=2&tab=invariants` },
  { name: "case-diff", path: `${CASE}?attempt=2&tab=diff` },
  { name: "multi-episode", path: `/runs/${RUN_PASS}/cases/booking-deposit-reminder` },
  { name: "truncated", path: `/runs/${RUN_FAIL}/cases/coder-billing-tests`, click: "evt_01JDS03" },
];
const SIZES = [
  { tag: "1440", width: 1440, height: 900 },
  { tag: "390", width: 390, height: 844 },
];
const THEMES = ["light", "dark"];

const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const problems = [];
for (const shot of SHOTS) {
  if (values.only && !shot.name.includes(values.only)) continue;
  for (const size of SIZES) {
    for (const theme of THEMES) {
      const ctx = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        deviceScaleFactor: size.width < 600 ? 2 : 1,
        colorScheme: theme,
      });
      const page = await ctx.newPage();
      page.on("console", (m) => {
        if (m.type() === "error" || m.type() === "warning")
          problems.push(`${shot.name} ${size.tag} ${theme}: ${m.text()}`);
      });
      page.on("pageerror", (e) => problems.push(`${shot.name}: ${e.message}`));
      await page.goto(values.base + shot.path, { waitUntil: "networkidle" });
      await page.waitForTimeout(300);
      if (shot.click) {
        const row = page.locator(`[data-key="${shot.click}"] [data-row-button]`);
        if (await row.count()) {
          const open = await row.getAttribute("aria-expanded");
          if (open !== "true") await row.click();
          await page.waitForTimeout(150);
        }
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 0) problems.push(`${shot.name} ${size.tag} ${theme}: horizontal overflow ${overflow}px`);
      const file = join(out, `${shot.name}-${size.tag}-${theme}.jpg`);
      await page.screenshot({ path: file, fullPage: values.full, type: "jpeg", quality: 82 });
      await ctx.close();
    }
  }
}
await browser.close();
if (problems.length) {
  console.log(problems.join("\n"));
  process.exitCode = 1;
}
console.log(`screenshots in ${out}`);
