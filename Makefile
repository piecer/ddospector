.DEFAULT_GOAL := help
# Pytest suites share a basetemp; never race it under make -j test.
.NOTPARALLEL:
.PHONY: help setup api web test test-api test-chat test-web test-tooling test-runs test-evidence test-phase3-config lint build test-e2e doctor runs-inspect runs-reconcile
help:
	@printf '%s\n' '  make projects-local WORKSPACE=<new-path>  Local OFFLINE Runs, Evidence and trial summaries'
	@printf '%s\n' 'DDoSpector · local UI workspace' '  make setup     Locked Python and web dependencies' '  make api       Local API on 127.0.0.1:5180' '  make web       UI on 127.0.0.1:5173 (separate terminal)' '  make test      API and UI unit/integration suites' '  make lint      Ruff, ESLint and TypeScript checks' '  make build     Production UI build' '  make test-e2e  Real Chromium + isolated API/browser state'
	@printf '%s\n' '  make test-phase3-config  Zero-network deployment-profile and CLI tests'
	@printf '%s\n' '  make doctor  Prerequisite check; reports BLOCKED for absent tooling and never installs'
	@printf '%s\n' '  make test-chat   Chat API and owned local-provider protocol tests'
	@printf '%s\n' '  make test-runs  Owned PostgreSQL + fresh Node parity (requires pinned image)' '  make test-e2e-web  Docker-free browser suite only' '  make test-e2e also runs the owned Runs browser and worker gates'
	@printf '%s\n' '  make runs-inspect RUN_ID=<id>  Read-only stuck-Run eligibility check'
	@printf '%s\n' '  make runs-reconcile RUN_ID=<id> EXPECTED_STATE=<state> EXPECTED_GENERATION=<n>  Exact compare-and-set recovery'
setup:
	uv sync --frozen
	npm --prefix web ci
	npm --prefix web exec -- playwright install --no-shell chromium
doctor:
	.venv/bin/python -m tools.doctor
runs-migrate:
	.venv/bin/python -m ddospector.runs.migrate
runs-inspect: export RUN_ID := $(RUN_ID)
runs-inspect:
	@.venv/bin/python -m ddospector.runs.reconcile inspect --run-id "$$RUN_ID"
runs-reconcile: export RUN_ID := $(RUN_ID)
runs-reconcile: export EXPECTED_STATE := $(EXPECTED_STATE)
runs-reconcile: export EXPECTED_GENERATION := $(EXPECTED_GENERATION)
runs-reconcile:
	@.venv/bin/python -m ddospector.runs.reconcile reconcile --run-id "$$RUN_ID" --expected-state "$$EXPECTED_STATE" --expected-generation "$$EXPECTED_GENERATION"
.PHONY: runs-migrate worker worker-once test-phase1
worker: worker-once
worker-once: export RUN_ID := $(RUN_ID)
worker-once:
	.venv/bin/python -m ddospector.runs.worker --run-id "$$RUN_ID"
test-phase1:
	uv run --frozen pytest tests/runs/test_supervised_worker.py tests/runs/test_phase1_postgres.py tests/runs/test_offline_failures.py tests/runs/test_offline_manifest.py tests/tooling -q
api:
	.venv/bin/python -m uvicorn ddospector.api.app:app --host 127.0.0.1 --port 5180 --workers 1 --no-proxy-headers
web:
	npm --prefix web run dev
test: test-api test-chat test-web test-tooling test-runs test-evidence test-phase3-config
test-api:
	uv run --frozen pytest tests/api -q
test-chat:
	uv run --frozen pytest tests/chat -q
test-web:
	npm --prefix web test
test-tooling:
	uv run --frozen python -m pytest tests/tooling -q
test-evidence:
	uv run --frozen pytest tests/evidence -q
test-phase3-config:
	uv run --frozen pytest tests/lab -q
.PHONY: test-runs-classify
test-runs-classify:
	@printf '%s\n' 'Runs pytest, including owned PostgreSQL when available; not Runs acceptance.'
	uv run --frozen pytest tests/runs -q
test-runs:
	@set -eu; umask 077; \
	id=$$(uv run --frozen python -B -m tools.runs_gate test); \
	export S02_RUNS_INVOCATION="$$id"; \
	xml="implementation-evidence/test-runs-$$id.xml"; \
	printf 'Runs JUnit: %s\n' "$$xml"; \
	uv run --frozen pytest tests/runs -q --junitxml="$$xml"; \
	.venv/bin/python -B -m tools.runs_gate parity
lint:
	uv run --frozen ruff check src tests/api tests/chat tests/runs tests/tooling tests/evidence tests/lab tools
	npm --prefix web run lint
	npm --prefix web run typecheck
build:
	npm --prefix web run build
.PHONY: test-e2e-web
test-e2e-web:
	npm --prefix web run test:e2e
test-e2e:
	uv run --frozen python -B -m tools.runs_gate browser
	$(MAKE) build
	$(MAKE) test-e2e-web
	@set -eu; umask 077; \
	out=$$(.venv/bin/python -B -c 'import tempfile; print(tempfile.mkdtemp(prefix="runs-ui-"))'); \
	printf 'Runs browser evidence: %s\n' "$$out"; \
	.venv/bin/python -B tests/runs/verify_client_wire.py --recovery-ui --layout-ui --output "$$out/client"; \
	.venv/bin/python -B tests/runs/verify_replay_ui.py --pipeline --output "$$out/pipeline"

.PHONY: phase1-local phase1-open phase1-worker
phase1-local phase1-open phase1-worker: export PHASE1_WORKSPACE := $(WORKSPACE)
phase1-worker: export PHASE1_RUN_ID := $(RUN_ID)
phase1-local:
	.venv/bin/python tools/phase1_local.py create --workspace "$$PHASE1_WORKSPACE"
phase1-open:
	.venv/bin/python tools/phase1_local.py open --workspace "$$PHASE1_WORKSPACE"
phase1-worker:
	.venv/bin/python tools/phase1_local.py worker --workspace "$$PHASE1_WORKSPACE" --run-id "$$PHASE1_RUN_ID"

.PHONY: projects-local
projects-local: export PHASE1_WORKSPACE := $(WORKSPACE)
projects-local:
	.venv/bin/python tools/phase1_local.py create --workspace "$$PHASE1_WORKSPACE" --projects

.PHONY: phase2-local test-phase2-storage
phase2-local: export PHASE1_WORKSPACE := $(WORKSPACE)
phase2-local:
	.venv/bin/python tools/phase1_local.py create --workspace "$$PHASE1_WORKSPACE" --evidence
test-phase2-storage:
	uv run --frozen pytest tests/evidence tests/api/test_evidence_transport.py tests/api/test_evidence_admission.py tests/api/test_boundary.py tests/tooling/test_evidence_fresh_setup.py tests/tooling/test_phase1_local.py tests/tooling/test_phase2_storage_targets.py tests/runs/test_evidence_postgres.py -q -o junit_family=legacy

.PHONY: phase2-evaluate test-phase2-evaluation
phase2-evaluate: export PHASE1_WORKSPACE := $(WORKSPACE)
phase2-evaluate: export PHASE2_EVIDENCE_ID := $(EVIDENCE_ID)
phase2-evaluate:
	.venv/bin/python tools/phase1_local.py evaluate --workspace "$$PHASE1_WORKSPACE" --evidence-id "$$PHASE2_EVIDENCE_ID"
test-phase2-evaluation:
	uv run --frozen pytest tests/evidence tests/api/test_evaluation_readonly.py tests/api/test_evidence_transport.py tests/api/test_evidence_admission.py tests/api/test_boundary.py tests/tooling/test_evidence_fresh_setup.py tests/tooling/test_phase1_local.py tests/tooling/test_phase2_storage_targets.py tests/tooling/test_evaluation_operator.py tests/runs/test_evidence_postgres.py tests/runs/test_evaluation_postgres.py -q -o junit_family=legacy
