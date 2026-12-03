CONTRACT ?= ../d108
RUN      := bun run --bun
REF      ?= HEAD

.PHONY: help deps lint test test-node test-integration test-consumers sync-contract

help: ## list the targets
	@awk -F':.*## ' '/^[a-z-]+:.*## /{printf "%-18s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

deps: ## install the packages bun.lock names
	@test -f bun.lock || { echo "deps: no bun.lock; run bun install once and commit bun.lock" >&2; exit 1; }
	bun ci

lint: ## type check and lint; nothing is rewritten
	$(RUN) tsc --noEmit
	$(RUN) tsc --noEmit -p tsconfig.node.json
	$(RUN) biome lint --error-on-warnings .
	shellcheck lint/probe.sh
	@sh lint/probe.sh

test: ## unit tests under Bun
	bun test

test-node: ## the same cases under Node, through Vitest
	node node_modules/vitest/vitest.mjs run

test-integration: ## integration tests under Bun, then under Node; fails when no test ran
	bun scripts/lane.ts integration
	node scripts/lane.ts integration

test-consumers: ## install the kit at REF (default HEAD; commits only) into a Bun app, its binary and a Node bundle; run each
	bun scripts/consumers.ts $(REF)

sync-contract: ## copy the corpus, the schema and secrets.json from ../d108
	cp $(CONTRACT)/golden/cases.json contract/cases.json
	cp $(CONTRACT)/golden/secrets.json contract/secrets.json
	cp $(CONTRACT)/schema/log-line.schema.json contract/log-line.schema.json
