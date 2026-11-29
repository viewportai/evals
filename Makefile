# One task interface for both languages. `make check` runs everything CI runs, in order.
# Node 25 and later ship without corepack: fall back to the pinned pnpm through npm.
PNPM := $(shell command -v corepack >/dev/null 2>&1 && echo "corepack pnpm" || echo "npm exec --yes pnpm@10.34.9 --")
UV := uv
.PHONY: build-dist setup setup-ts setup-py codegen fix lint lint-ts lint-py types types-ts types-py test test-ts test-py \
        conformance build build-viewer build-ts build-py pack-check wheel-check examples docs check

setup: setup-ts setup-py
setup-ts:
	# A placeholder CLI so pnpm can link the viewport-evals bin before the first build (build-dist replaces it).
	node -e "const f='ts/dist/cli/bin.js',fs=require('fs');if(!fs.existsSync(f)){fs.mkdirSync('ts/dist/cli',{recursive:true});fs.writeFileSync(f,'#!/usr/bin/env node\\nconsole.error(\"viewport-evals: run make build-dist first\");process.exit(1);\\n')}"
	$(PNPM) install
setup-py:
	cd python && $(UV) sync --all-extras

codegen:
	node scripts/codegen.mjs

fix:
	$(PNPM) exec biome check --write .
	cd python && $(UV) run ruff format . && $(UV) run ruff check --fix .

lint: lint-ts lint-py
lint-ts:
	$(PNPM) exec biome check .
lint-py:
	cd python && $(UV) run ruff check . && $(UV) run ruff format --check .

types: types-ts types-py
types-ts:
	cd ts && $(PNPM) exec tsc --noEmit
types-py:
	cd python && $(UV) run pyright && $(UV) run mypy

test: test-ts test-py
test-ts:
	# Tests import the package by name (init writes viewport.config.ts against it), so build the dist first.
	cd ts && $(PNPM) exec tsup && $(PNPM) exec vitest run --coverage
test-py:
	cd python && $(UV) run pytest --cov=viewportai.evals --cov-report=term-missing:skip-covered

conformance:
	node scripts/conformance.mjs
	node scripts/results-parity.mjs

# The viewer builds first: its static app ships inside both packages (DESIGN 20.7, 20.10).
build: build-viewer build-ts build-py pack-check wheel-check
build-viewer:
	cd viewer && $(PNPM) run build
	node scripts/copy-viewer.mjs
wheel-check:
	node scripts/check-wheel.mjs
pack-check:
	node scripts/check-pack.mjs
build-ts: build-viewer
	cd ts && $(PNPM) exec tsup && $(PNPM) exec publint --pack npm && $(PNPM) exec attw --pack . --profile esm-only
build-py: build-viewer
	cd python && $(UV) build

# Examples (and docs snippets) import the packages by name, so they need the built TS dist and viewer bundle.
build-dist: build-viewer
	cd ts && $(PNPM) exec tsup
	# Re-link workspace bins: on a fresh checkout `pnpm install` ran before dist/cli/bin.js existed.
	$(PNPM) install --frozen-lockfile --offline
examples: build-dist
	node scripts/run-examples.mjs

docs: build-dist
	node scripts/check-docs.mjs

check: lint types test conformance build examples docs
