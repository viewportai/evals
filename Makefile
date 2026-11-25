# One task interface (FOUNDATIONS 10.2). `make check` runs everything in order.
PNPM := corepack pnpm
UV := uv
.PHONY: setup setup-ts setup-py codegen fix lint lint-ts lint-py types types-ts types-py test test-ts test-py \
        conformance build build-ts build-py pack-check wheel-check examples docs check

setup: setup-ts setup-py
setup-ts:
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
	cd ts && $(PNPM) exec vitest run --coverage
test-py:
	cd python && $(UV) run pytest --cov=viewportai.evals --cov-report=term-missing:skip-covered

conformance:
	node scripts/conformance.mjs
	node scripts/results-parity.mjs

build: build-ts build-py pack-check wheel-check
wheel-check:
	node scripts/check-wheel.mjs
pack-check:
	node scripts/check-pack.mjs
build-ts:
	cd ts && $(PNPM) exec tsup && $(PNPM) exec publint --pack npm && $(PNPM) exec attw --pack . --profile esm-only
build-py:
	cd python && $(UV) build

examples:
	node scripts/run-examples.mjs

docs:
	node scripts/check-docs.mjs

check: lint types test conformance build examples docs
