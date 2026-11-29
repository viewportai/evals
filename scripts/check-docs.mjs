// Docs gate: every Python and TypeScript block in README.md and docs/**/*.mdx runs with no API
// keys, no em dashes, relative links resolve, frontmatter has a title and a description. A block whose fence says
// `norun` is shown only.
//
// - TypeScript runs from examples/ts/.docs, where node_modules links `@viewportai/evals` to the built package
//   (ts/dist; run `cd ts && corepack pnpm exec tsup` first) and every framework to ts/node_modules. A block that
//   imports from "vitest" runs as a vitest test file with the `@viewportai/evals/vitest` setup; others run in node.
// - Python runs with `uv run --project python`. A block that defines `test_` functions runs under pytest with the
//   viewport_evals plugin on (as users get it); others run as a script.
// - A YAML block with a top-level `input:` or `cases:` key is a case file: `viewport-evals validate` must accept it.
//
// README.md cannot include files on GitHub, so a README block preceded by `<!-- include: examples/<path>[#region] -->`
// must equal that file (or region) byte for byte, and a block preceded by `<!-- output: examples/<path> [...] -->`
// must equal the stdout of running each listed example with no keys. README code and output are real, not retyped.
//
// Usage: node scripts/check-docs.mjs [path-filter]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const root = join(import.meta.dirname, "..");
const filter = process.argv[2];
const files = ["README.md", "ts/README.md", "python/README.md"]; // the repo page, the npm page and the PyPI page
const walk = (dir) => {
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(dir, e.name));
    else if (e.name.endsWith(".mdx") || e.name.endsWith(".md")) files.push(join(dir, e.name));
  }
};
if (existsSync(join(root, "docs"))) walk("docs");

const cli = join(root, "ts", "dist", "cli", "bin.js");
if (!existsSync(cli)) {
  console.log("FAIL ts/dist is missing: run `cd ts && corepack pnpm exec tsup` first");
  process.exit(1);
}

const tmp = join(root, "examples", "ts", ".docs");
const py = join(root, "python");
const pytmp = join(py, ".docs");
const clean = () => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(pytmp, { recursive: true, force: true });
};
clean();
mkdirSync(join(tmp, "node_modules", "@viewportai"), { recursive: true });
mkdirSync(pytmp, { recursive: true });

// Resolve packages the way a user's project would: the built @viewportai/evals plus its optional peers.
const tsModules = join(root, "ts", "node_modules");
symlinkSync(join(root, "ts"), join(tmp, "node_modules", "@viewportai", "evals"), "dir");
for (const e of readdirSync(tsModules, { withFileTypes: true })) {
  if (e.name.startsWith(".")) continue;
  if (e.name.startsWith("@")) {
    mkdirSync(join(tmp, "node_modules", e.name), { recursive: true });
    for (const s of readdirSync(join(tsModules, e.name))) {
      const to = join(tmp, "node_modules", e.name, s);
      if (!existsSync(to)) symlinkSync(join(tsModules, e.name, s), to, "dir");
    }
  } else symlinkSync(join(tsModules, e.name), join(tmp, "node_modules", e.name), "dir");
}
writeFileSync(join(tmp, "package.json"), '{ "private": true, "type": "module" }\n');
writeFileSync(
  join(tmp, "vitest.config.mjs"),
  'import { defineConfig } from "vitest/config";\n' +
    'export default defineConfig({ test: { setupFiles: ["@viewportai/evals/vitest"], include: ["**/*.test.ts"] } });\n',
);
writeFileSync(join(pytmp, "pytest.ini"), "[pytest]\nasyncio_default_fixture_loop_scope = function\n");

// No keys, no CI-only behavior leaking in from the caller's shell.
const env = { ...process.env };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|SECRET/i.test(key)) delete env[key];
delete env.VIEWPORT_EVALS_MODE;
delete env.NODE_ENV;

let failed = 0;
let ran = 0;
let skipped = 0;
let includes = 0;
const fail = (msg) => {
  failed++;
  console.log(`FAIL ${msg}`);
};
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).toString();

const fence = /^```([\w-]*)([^\n]*)\n([\s\S]*?)^```$/gm;

/** A file's text, or one `#region` of it (markers dropped, common indentation removed). */
const regionOf = (abs, region) => {
  const src = readFileSync(abs, "utf8");
  if (!region) return src;
  const lines = src.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^\\s*(//|#)\\s*#?region ${region}\\s*$`).test(l));
  const end = lines.findIndex((l, i) => i > start && /^\s*(\/\/|#)\s*#?endregion\b/.test(l));
  if (start < 0 || end < 0) return null;
  const body = lines.slice(start + 1, end);
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  return `${body.map((l) => l.slice(indent)).join("\n")}\n`;
};

/** Run one example the way `make examples` does (keyless, CI on) and return its stdout. */
const exampleOutput = (path) => {
  const abs = join(root, path);
  const ts = path.endsWith(".ts");
  const args = ts
    ? [process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", abs]]
    : ["uv", ["run", "--project", py, "python", abs]];
  return execFileSync(args[0], args[1], {
    cwd: dirname(abs),
    env: { ...env, CI: "true", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  }).toString();
};
let mirrored = 0;

for (const file of files) {
  const text = readFileSync(join(root, file), "utf8");
  if (text.includes("—")) fail(`${file}: contains an em dash`);
  if (file.endsWith(".mdx") && !/^---\ntitle: .+\ndescription: .+\n(?:[\s\S]*?\n)?---\n/.test(text))
    fail(`${file}: frontmatter needs title and description`);
  // Links outside code blocks only.
  const prose = text.replace(fence, "").replace(/`[^`\n]*`/g, "");
  for (const m of prose.matchAll(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g)) {
    const target = m[1].split("#")[0];
    if (target === "") continue;
    const base = join(dirname(join(root, file)), target);
    if (![base, `${base}.mdx`, join(base, "index.mdx")].some((c) => existsSync(c)))
      fail(`${file}: broken link ${m[1]}`);
  }
  // Markdown images need alt text (their targets are checked with the links above).
  for (const m of prose.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g))
    if (!m[1].trim()) fail(`${file}: image without alt text: ${m[2]}`);
  // Local images (<img src>, <picture> <source srcset>) must exist, and every <img> needs alt text.
  for (const m of prose.matchAll(/<(img|source)\b[^>]*>/g)) {
    if (m[1] === "img" && !/\balt="[^"]+"/.test(m[0])) fail(`${file}: <img> without alt text: ${m[0].slice(0, 80)}`);
    for (const s of m[0].matchAll(/\b(?:src|srcset)="([^"]+)"/g)) {
      if (/^(https?:|data:)/.test(s[1])) continue;
      if (!existsSync(join(dirname(join(root, file)), s[1].split(/\s/)[0]))) fail(`${file}: missing image ${s[1]}`);
    }
  }
  // Docs pull code from examples/ by reference: no copied ts/python.
  if (file.startsWith("docs")) {
    for (const m of text.matchAll(fence)) {
      if (["python", "py", "ts", "tsx", "typescript", "js", "javascript"].includes(m[1]))
        fail(`${file}: fenced ${m[1]} block; include it from examples/ with <include> instead`);
    }
    for (const m of prose.matchAll(/<include([^>]*)>([^<]+)<\/include>/g)) {
      includes++;
      const [target, region] = m[2].trim().split("#");
      const abs = join(dirname(join(root, file)), target);
      if (!abs.startsWith(join(root, "examples") + sep)) fail(`${file}: include outside examples/: ${m[2]}`);
      else if (!existsSync(abs)) fail(`${file}: include target missing: ${m[2]}`);
      else if (region) {
        const src = readFileSync(abs, "utf8");
        const open = new RegExp(`^\\s*(//|#)\\s*#?region ${region}\\s*$`, "m");
        const close = new RegExp(`^\\s*(//|#)\\s*#?endregion( ${region})?\\s*$`, "m");
        if (!open.test(src) || !close.test(src)) fail(`${file}: region "${region}" not found in ${target}`);
      }
      if (!/\blang="[\w-]+"/.test(m[1])) fail(`${file}: include needs lang="...": ${m[2]}`);
    }
  }
  if (file === "README.md") {
    for (const m of text.matchAll(fence)) {
      const marker = /<!--\s*(include|output):\s*(.+?)\s*-->\s*$/.exec(
        text.slice(0, m.index).trimEnd().split("\n").pop(),
      );
      if (!marker) continue;
      const [, kind, spec] = marker;
      for (const target of kind === "include" ? [spec] : spec.split(/\s+/)) {
        const [path, region] = target.split("#");
        if (!path.startsWith("examples/") || !existsSync(join(root, path))) {
          fail(`${file}: <!-- ${kind}: ${target} --> does not name a file under examples/`);
          continue;
        }
        try {
          const want = kind === "include" ? regionOf(join(root, path), region) : exampleOutput(path);
          if (want === null) fail(`${file}: region "${region}" not found in ${path}`);
          else if (want !== m[3])
            fail(`${file}: block differs from ${kind === "include" ? target : `the output of ${path}`}:\n${want}`);
          else mirrored++;
        } catch (err) {
          fail(`${file}: running ${path} failed:\n${`${err.stdout ?? ""}${err.stderr ?? ""}`.trim().slice(-2500)}`);
        }
      }
    }
  }
  if (filter && !file.includes(filter)) continue;
  let n = 0;
  for (const m of text.matchAll(fence)) {
    const [, lang, info, code] = m;
    if (!["python", "ts", "yaml"].includes(lang)) continue;
    n++;
    if (info.includes("norun")) {
      skipped++;
      continue;
    }
    const name = `${relative(root, file).replace(/[^A-Za-z0-9]+/g, "_")}_${n}`;
    try {
      if (lang === "python") {
        const p = join(pytmp, `${name}.py`);
        writeFileSync(p, code);
        if (/^(async )?def test_/m.test(code)) {
          const tp = join(pytmp, `test_${name}.py`);
          writeFileSync(tp, code);
          rmSync(p);
          run(
            "uv",
            ["run", "--project", py, "pytest", "-q", "-c", join(pytmp, "pytest.ini"), "-p", "viewport_evals", tp],
            root,
          );
        } else {
          run("uv", ["run", "--project", py, "python", p], pytmp);
        }
      } else if (lang === "ts") {
        if (/from "vitest"/.test(code)) {
          const p = join(tmp, `${name}.test.ts`);
          writeFileSync(p, code);
          run(join(tsModules, ".bin", "vitest"), ["run", "--config", "vitest.config.mjs", `${name}.test.ts`], tmp);
        } else {
          const p = join(tmp, `${name}.ts`);
          writeFileSync(p, code);
          run("node", ["--experimental-strip-types", "--no-warnings", p], tmp);
        }
      } else {
        if (!/^(input|cases):/m.test(code)) continue;
        const p = join(tmp, `${name}.yaml`);
        writeFileSync(p, code);
        run("node", [cli, "validate", p], tmp);
      }
      ran++;
    } catch (err) {
      const out = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || String(err);
      fail(`${file} block ${n} (${lang}${info}):\n${out.slice(-2500)}`);
    }
  }
}
clean();
console.log(
  `${files.length} files, ${ran} snippets ran, ${skipped} norun, ${includes} includes checked, ${mirrored} README blocks match an example or its output`,
);
if (failed > 0) process.exit(1);
