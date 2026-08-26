# Evenue task runner.
#
# A Makefile rather than npm workspaces on purpose: each app keeps its own
# package-lock.json and its own node_modules, which is exactly what the
# per-app Dockerfiles' `npm ci` expects. Adding a root workspace would hoist
# dependencies and make those lockfiles inert.

APPS := api scraper web
MONGO_PORT ?= 27017
MONGO_URI ?= mongodb://127.0.0.1:$(MONGO_PORT)
DB_NAME ?= evenue_bench
K8S_VERSION ?= 1.36.0

.DEFAULT_GOAL := help
.PHONY: help install test test-api test-scraper test-web lint lint-infra \
        verify-sources dedupe-report bench seed clean-results check

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
	  | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

install: ## npm ci in every app
	@for app in $(APPS); do \
	  echo "==> apps/$$app"; \
	  (cd apps/$$app && npm ci) || exit 1; \
	done

test: test-api test-scraper test-web ## Run every test suite

test-api: ## API tests (unit + integration against a real mongod)
	@echo "==> apps/api"
	@cd apps/api && npm test

test-scraper: ## Scraper tests
	@echo "==> apps/scraper"
	@cd apps/scraper && npm test

test-web: ## Web component tests
	@echo "==> apps/web"
	@cd apps/web && npm test

lint: ## ESLint the web app
	@cd apps/web && npm run lint

lint-infra: ## Validate Kubernetes manifests, compose file and Dockerfiles
	@echo "==> kubeconform (strict, k8s $(K8S_VERSION))"
	@kubeconform -strict -summary -kubernetes-version $(K8S_VERSION) infra/k8s/evenue.yaml
	@echo "==> yamllint"
	@yamllint -c infra/k8s/.yamllint infra/k8s/evenue.yaml docker-compose.yml
	@echo "==> hadolint"
	@hadolint apps/api/Dockerfile apps/scraper/Dockerfile apps/web/Dockerfile
	@echo "all infrastructure checks passed"

check: test lint lint-infra ## Everything CI would run

verify-sources: ## Probe every registered source and regenerate registry-status.json
	@cd apps/scraper && npm run verify:sources

dedupe-report: ## Precision/recall of the fuzzy matcher on the labelled pair set
	@cd apps/api && npm run dedupe:report

seed: ## Seed $(DB_NAME) with 12k synthetic listings and report end-to-end dedup
	@cd apps/api && MONGO_URI=$(MONGO_URI) DB_NAME=$(DB_NAME) \
	  node scripts/seed.js --count 12000 --drop

bench: ## Query latency + explain() plans against $(DB_NAME)
	@cd apps/api && MONGO_URI=$(MONGO_URI) DB_NAME=$(DB_NAME) npm run bench:query

clean-results: ## Remove generated (uncommitted) perf artifacts
	@rm -f perf/results/*.tmp.json
