# Contributing to Viewport Evals

Thanks for helping. This repo holds two packages that implement one spec: `ts/` (npm `@viewportai/evals`) and
`python/` (PyPI `viewport-evals`), plus the results viewer in `viewer/` that ships inside both. A behavior change
lands in both languages, with a conformance vector in `spec/` that proves they agree.

## Setup

Requirements: runtime: Node 22.3 or later (Viewport Core needs it); building from source: Node 22.18 or later (tsup
needs it), with corepack (it provides the pinned pnpm). Python 3.11+ and uv. The package's `engines` field states the
runtime need (`>=22.3`), so this repo's build tools need a newer Node than the published package does.

Until `@viewportai/core` and `viewport-core` are published, this repo builds against a sibling checkout of the
`core` repo at `../core`: pnpm links `../core/ts` and uv installs `../core/python` in editable mode. Core's TypeScript
package must be built once (and again after you change it):

```sh
git clone https://github.com/viewportai/core.git && git -C core checkout ed0dabc   # core 0.1.0
git clone https://github.com/viewportai/evals.git
(cd core && corepack pnpm install && corepack pnpm --filter @viewportai/core build)
cd evals
make setup        # pnpm install and uv sync --all-extras
make check        # everything CI runs, in order
```

## Make targets

| Target | What it runs |
|---|---|
| `make check` | `lint types test conformance build examples docs`; run it before every PR |
| `make lint` / `make fix` | Biome for TypeScript, Ruff for Python (`fix` applies the fixes) |
| `make types` | `tsc --noEmit`, pyright and mypy, all strict |
| `make test` | vitest and pytest with coverage |
| `make conformance` | every vector in `spec/conformance/` through both implementations; fails on any difference |
| `make build` | the viewer, the npm package (publint, attw) and the wheel, plus pack and wheel checks |
| `make examples` | every example in `examples/` with no API keys and `CI=true` (strict replay) |
| `make docs` | README and `docs/` snippets run; includes, links and README outputs are checked |

## Examples

Examples are the docs: every page includes its code from `examples/`. An example exists in both languages under the
same name unless its subject exists in only one:

| Example | Language | Why |
|---|---|---|
| `ai-sdk` | TypeScript | the Vercel AI SDK is a JavaScript library |
| `claude-agent-sdk` | TypeScript | the TypeScript adapter's standalone example; Python covers the same adapter in `coding-agent` |
| `vitest-repeat` | TypeScript | `repeat(...)` for vitest; Python's counterpart is `pytest-marker` |
| `dbos` | Python | the DBOS durable-workflow bridge is Python only |
| `pytest-marker` | Python | `@pytest.mark.viewport(runs=..., pass_threshold=...)`; TypeScript's counterpart is `vitest-repeat` |

```sh
node scripts/run-examples.mjs                         # all of them (what make examples runs, after build-dist)
node scripts/run-examples.mjs marketing-send booking  # only these, both languages
```

Inside one example: `corepack pnpm test` in `examples/ts/<name>`, or
`uv run --project ../../../python pytest main.py` in `examples/python/<name>`. Run `make build-dist` first on a fresh
checkout; examples import the built TypeScript package. Examples use scripted models or recorded fixtures, never keys.
Python examples share pytest settings from `examples/python/pyproject.toml`; it is config only, not a project.

## Docs

`docs/**/*.mdx` never contain copied code: they use `<include lang="...">../../examples/...#region</include>`. The
README cannot include files on GitHub, so its blocks carry `<!-- include: examples/... -->` (the block must equal the
file byte for byte) and `<!-- output: examples/... -->` (the block must equal that example's real stdout).
`make docs` enforces both.

## Rules

- Conventional commits: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `build:`, `chore:`, with an optional scope
  (`fix(ts):`, `feat(viewer):`). Small commits, one change each.
- Every behavior change has a test in both languages, and a conformance vector when it is observable across them.
- Messages come from `spec/messages/v1.yaml`. Changing wording means a new catalog version, never an in-place edit.
- Strict types in both languages, lint clean, coverage on the core modules stays above 90%.
- Examples and docs snippets run with no API keys.
- Writing style: direct, specific, no em dashes.

## Conformance

`spec/conformance/` holds language-neutral vectors. `node scripts/conformance.mjs` runs both implementations and
fails on any difference. `--fill` writes missing `expected` blocks from the TypeScript implementation; review every
filled block before committing it.

## Security

Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). Never open a public issue for one.
