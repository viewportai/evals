# Contributing to Viewport Evals

Thanks for helping. This repo holds two packages that implement one spec: `ts/` (npm `@viewportai/evals`) and
`python/` (PyPI `viewport-evals`). A behavior change lands in both, with a conformance vector in `spec/` that proves
they agree.

## Setup

Requirements: Node 22+, pnpm through corepack, Python 3.11+, uv.

```sh
make setup     # installs both languages
make check     # lint, types, tests, conformance, build, examples, docs
```

Until `@viewportai/core` is published, this repo expects the `core` repo checked out next to it (`../core`), linked
by path in both languages.

## Rules

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
- Every behavior change has a test in both languages, and a conformance vector when it is observable across them.
- Messages come from `spec/messages/v1.yaml`. Changing wording means a new catalog version, never an in-place edit.
- Strict types in both languages, lint clean, coverage on the core modules stays above 90%.
- Examples and docs snippets run with no API keys (recorded fixtures or scripted fakes).
- Writing style: direct, specific, no em dashes.

## Conformance

`spec/conformance/` holds language-neutral vectors. `node scripts/conformance.mjs` runs both implementations and
fails on any difference. `--fill` writes missing `expected` blocks from the TypeScript implementation; review every
filled block before committing it.
