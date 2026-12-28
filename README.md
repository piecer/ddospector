# DDoSpector

AI-Powered DDoS Defense Validation Framework

Find the gaps before attackers do.

AI-powered open-source framework for automated DDoS defense testing, mitigation gap discovery, and security validation.

The project began as the UI-first implementation described in `PLAN.md`; that historical plan is preserved. The current runtime keeps every outbound path default-closed, but can expose bounded LIVE baseline/TEST_LOAD, MCP discovery and one scoped tool call, and actual model inference when the exact process authority and action-specific operator confirmation requirements are satisfied. Naming and compatibility are documented in `docs/NAMING.md`.

## Current status

What works, what does not and what comes next: one page, [`STATUS.md`](STATUS.md).
Prerequisites and the BLOCKED-vs-failure distinction: `docs/DEV_SETUP.md`.
License: Apache-2.0 (`LICENSE`). Vulnerability reporting: `SECURITY.md`. Gates and the evidence rule: `CONTRIBUTING.md`.

## Evidence-based defense diagnostics

[Offline diagnostics and retesting](docs/DEFENSE_DIAGNOSIS.md) identify deviations, evidence gaps,
review actions and measurable recheck criteria. Inspect the diagnostics in a capture comparison or
project history. For unattended, read-only comparisons of existing files, build the Node CLI with
`node web/build-diagnosis.mjs <new-output.mjs>`. The CLI and UI share rules; the OFFLINE queue worker
prepares Runs separately. Neither a completed Run nor a favorable trend certifies defense effectiveness.

## Try a local PCAP comparison

Open **Runs → Compare PCAP files** or `/capture-trial` on the Web app. Compare a
bundled synthetic pair or two approved, de-identified Ethernet PCAP files. The
comparison page needs no API, PostgreSQL or device. The selected files are read
locally, not uploaded. For a disconnected browser, build the standalone file
from the repository root with the locked Web dependencies installed:

```sh
# Choose a new output file. The builder refuses to overwrite an existing one.
node web/build-capture.mjs "$HOME/DDoSpector-PCAP.html"
```

Open the HTML in Chromium. Run sample B at 95–100%, then change the minimum
to 90 and compare again. The same nine of ten records match in both cases.
The range comparison concerns observed bytes only, not packet loss, replay,
service health or defense success. It neither publishes evidence nor starts a
Run. [Formats, limits and report interpretation (한국어)](docs/UI_GUIDE_KO.md#pcap).

Enable **Combined report** to include normalized device events, service probes
and CPU/memory CSVs. Bundled examples and user files are separate. For **My
files**, choose the PCAP pair first, then attach at least one CSV. Download
blank headers in the form. The page aligns observations to the ingress time
window, reports missing inputs separately and compares observed values with
editable limits. Export the combined JSON or print the current report to PDF.
This is a local, unverified observation summary, not a stored Evidence result.

Open **Trial management** to create a project. Set comparison limits, optionally
select **Combined report**, name a scenario and choose **Add with current criteria**.
Run a comparison and use **Record and save** in the result. **Refresh saved projects**
lists browser copies. **Back up project** creates a portable JSON file; use **Open
project backup as a copy** on another machine. Keep backups outside browser storage.
Only selected results are recorded. A changed rule set needs a new version before
recording; comparisons do not span versions or synthetic/unverified source types.
Project JSON reports and printable summaries are for review, not import.
[Trial management and limits (한국어)](docs/UI_GUIDE_KO.md#trial-projects).

## Supervised local server with trial history

After [Phase 1 setup](docs/PHASE1_LOCAL.md), use `make projects-local WORKSPACE="$HOME/trials"`
with a **new** private, durable path. This installs Runs, Evidence and trial storage in
order, without adopting an old database. Open `http://127.0.0.1:5175/capture-trial`.
Stop with Ctrl-C and use `make phase1-open WORKSPACE="$HOME/trials"` to reopen.
The default API without a configured database still returns 503 for storage routes.

Under **Trial management → Server projects and history**, select a server scenario
version to import only its delivery bounds. Server saves are explicit, separate from
browser saves, and contain names, criteria, hashes and observations, never PCAP or CSV
contents. Reopen a server copy to continue it; a backup or browser copy starts a new
server identity. Conflicting edits are refused. Linked Runs and Evidence are read-only
references, not new evaluation results. This unauthenticated flow is for trusted local
users only; do not expose it on a network. The standalone HTML remains offline.

## Phase 1: supervised OFFLINE trial

The approved first milestone is implemented and verified: a human-supervised
local workspace, one explicitly selected OFFLINE worker invocation, and actual
stored results in the English/Korean UI. Normal shutdown retains data; reopening
is explicit. This is preparation, not traffic generation or a defense verdict.

After the prerequisites in `docs/PHASE1_LOCAL.md`, use a new durable directory:

```sh
make phase1-local WORKSPACE="$HOME/p1-local"
# Separate terminal: replace the placeholder with the UUID copied from the UI:
make phase1-worker WORKSPACE="$HOME/p1-local" RUN_ID='<exact-run-id>'
# After normal Ctrl-C shutdown, reopen retained data:
make phase1-open WORKSPACE="$HOME/p1-local"
```

Scope and evidence: `docs/PHASE1_ACCEPTANCE.md` and
`docs/PHASE1_SUPERVISED_OFFLINE.md`. Automatic recovery, multiworker operation and
the original full S02 acceptance remain deferred. Existing workspaces use `open`,
not `create`; never delete data or use the legacy daemon to force progress.

## Historical S02 manual-review checkpoint

Preserved record, moved to `docs/history/README.md`. It does not certify the current goal:
the current scope is `docs/PHASE1_SUPERVISED_OFFLINE.md`, and `docs/S02_REVIEW_CHECKPOINT.md`
holds the verified scope, known gaps and review steps. At that preserved checkpoint, no
LIVE traffic, device control or defense evaluation was enabled.

## Run locally

Requirements: Node.js compatible with the locked Vite version (Node 24 was used), npm, and uv. The project Python environment uses Python 3.12; do not change system Python.

```sh
make setup
make api       # terminal 1: 127.0.0.1:5180
make web       # terminal 2: 127.0.0.1:5173
```

Open `http://127.0.0.1:5173`. From Windows with WSL localhost forwarding enabled, use the same address. The processes bind loopback only. An occupied port is an error; never stop another application's process to make room.

For the only supported external-development topology—loopback Vite/API behind an
authenticated TLS reverse proxy—see `docs/DEVELOPMENT_ACCESS.md`. Direct raw-HTTP
LAN binding or tunnel exposure is unsupported. The origin exception is not
authentication; admitted clients can use chat and, when separate process authorities
are enabled, can complete the corresponding operator-gated LIVE/MCP/AI flows.

## Layout

- Workspace: Overview, Campaigns, Runs, Findings, Evidence
- Lab configuration: Targets, Instruments, MCP servers, Traffic profiles
- AI & governance: AI agent, AI settings, Skill library, Approvals
- System: Audit log, Settings

The persistent shell has local API status, a hydrated runtime mode (`OFFLINE` or `OPERATOR_GATED_OUTBOUND`), a saved English/한국어 preference, responsive navigation, and a Ctrl/Cmd+K page search. The overview is a setup workspace; its component diagram is a planned topology, not live telemetry.

## Draft workflows in this slice

1. Add a target draft (DUT or SINK). Registration does not authorize any traffic.
2. Add an MCP server draft with transport, endpoint/registered ID and usage instructions. Registration does not connect a server or run a command.
3. Inspect versioned built-in Skills or create a custom draft Skill.
4. Assign Skills and MCP guidance to the review-only agent profile, then save the selection.
5. Preview the assembled instruction context. This is deterministic text assembly, not an LLM response, model inference, tool call or executed test.
6. Create a campaign draft from a real registered target and a profile template. Inspect actual changes in the audit log.
7. Manage model configuration drafts in AI settings: protocol, model ID, endpoint, credential environment-variable reference, advanced options, an explicit default and a review-agent binding. Saving does not call or activate a model.
8. In Traffic profiles, create a scenario using registered DUT/SINK targets, explicit expected policy, observation criteria, traffic budgets and required evidence. Open Scenario history to inspect a frozen revision or edit its latest version. Every save appends a new immutable version and verifies the returned record against its history; it never authorizes or starts execution.

A Skill explains how an agent should work. It cannot grant approval, override safety policy or enable execution. User-authored content retains its original language; the UI does not invent translations.

AI settings manage multiple model configuration drafts. Saving a profile never activates a provider, and credential values are not stored. Under the exact AI process authority, an explicit connection test or model-discovery probe can make one bounded request. A separately requested inference additionally requires an operator-owned allowlist binding for the exact profile ID, endpoint and credential reference, including an empty reference, before DNS or credential resolution; it then returns one bounded actual provider response. Automatic probing, provider activation and failover execution remain unavailable. Existing version-1 draft files are validated and migrated in memory on read, then persisted as version 2 on the next authorized mutation. The previous drafts and audit history are preserved; corrupt files are not repaired silently.

## Local callback execution authority

The opt-in `ddospector.lab.session.SessionOwner` now requires a separately
confirmed local-callback authority document, not just profile confirmation or
scenario registration. It binds the exact profile/budget, declared site context,
private state-directory identity and a finite validity window. The former
three-argument call is refused; local records/snapshots are schema 2.
See `docs/P0B1_EXECUTION_AUTHORITY.md` and `docs/PHASE3_SESSION_OWNER.md`.
That callback primitive alone does not add HTTP/capture, an independent Guardian,
physical-stop proof or authenticated remote approval. The separate current LIVE HTTP
vertical remains default-closed and requires the process authority plus exact validation,
explicit operator confirmation, an owner-only session and a single cumulative budget.

## Deliberate boundaries

The separate CHAT-01 text-chat contract is documented in `docs/CHAT_CONTRACT.md`.
It uses explicit session consent and a supported local, unauthenticated
Chat Completions model; saving configuration or previewing instructions still
does not activate inference. Runtime readiness and conversation results come
from `/api/v1/chat`, not the legacy draft capability flags. Text-only chat remains
the default. The separately consented CHAT-02A/B1/B2 companion path is specified in
`docs/CHAT_TOOLS_CONTRACT.md`: native Agent/Skill reads and one exactly approved
Agent name/Skill-assignment write, with conflict checks, audit and stored readback.
CHAT-02B1 adds a separate target-only permission scope for target reads and one
exactly approved target creation. CHAT-02B2 implements a third, Skill-only scope
for existing localized Skill reads and one exactly approved custom draft creation.
Agent v1 remains the default; Target v2 and Skill v3 do not widen each other's
authority. Tool runtime v3 advertises four tools, but each grant exposes only its
own read/propose pair. Read tool availability before selecting a creation scope.
Target registration is syntax-only and never probes or sends traffic to a target.
Skill creation preserves literal name/description/instructions/category, duplicates
the supplied text into both locales without translation, and saves the full draft
with fixed safety policy and a separate audit. It does not assign or execute a Skill.
Existing limits are unchanged: a manually valid Skill can be too large for the
complete chat receipt/exchange and is then refused, never truncated.
Saved targets use the existing Targets inventory; saved Skills use bounded
operator summaries and one explicitly selected full record in Skills details.
Receipt-confirmed Skill details mean full-record equality at the receipt's revision
floor, not independent confirmation of its audit. Reloaded ID-only links inspect
the current record, not a lost historical receipt. Explicit GET retry, cancellation
and close preserve dirty forms and never replay a mutation.
Provider settings, MCP assignments and execution are not writable by these tools.
CHAT-02B3 now includes the public scenario create/version-append workflow with
separate exact approval; actual-model acceptance remains separate. Multi-step
planning remains CHAT-03.
No target or Skill update/delete is exposed. None of these permissions can be
inferred from model or Skill text. A saved tool result is separate from final
model-text success.

Historical status: CHAT-02B2 at checkpoint `4412cc9` was implementation work in progress, not an
accepted full feature or MVP. Component reviews are closed, but fresh current-source
all-variant producer capture/replay, normal PostgreSQL/separate-worker parity,
browser/resource acceptance and final canonical gates remain open. Historical B1
raw evidence remains frozen; it cannot be relabeled as current producer evidence.
New capture and mandatory freshness checks must be promoted together. CHAT-02A
final-explanation acceptance (A-FINAL) and selected-model B1 acceptance remain open;
synthetic Agent/Target/Skill fixtures do not close them or expand model budgets.

The later `72f7d36` checkpoint closed B2 controlled-provider fixture acceptance,
not selected-model or DUT acceptance. The P0-A normal-wire refresh preserves the
historical corpus and adds a separate actual PG/worker capture with source and
cleanup receipts. Current verification scope and the remaining model/deployment
gates are recorded in `docs/NORMAL_WIRE_VERIFICATION.md`.

Outbound capabilities remain default-closed. With the exact process authority and a separate operator validation/confirmation, LIVE can execute one bounded baseline plus at most two sequential TEST_LOAD requests to the same owned target, MCP can perform discovery and one separately confirmed no-retry scoped tool call, and AI can return one bounded actual provider response. The only automatic LIVE result is the scoped `SERVICE_PROBE_ONLY` result from complete measured TEST_LOAD evidence; instrument/device control, autonomous approvals, full defense verdicts and general live-evidence capture remain unavailable. The OFFLINE Runs route reads actual run storage; it shows an unavailable state when storage is absent, not fabricated empty history. The supervised Phase-1 path is accepted; full original S02 integration remains unaccepted.

The ordinary API stores drafts in `.local/ui-drafts.json` (override `DDOSPECTOR_UI_STATE_PATH`; legacy `AIDDOS_UI_STATE_PATH` remains supported). This single-process JSON store is separate from PostgreSQL OFFLINE run storage. Ordinary API startup does not provision a database or migrate drafts. Explicit Phase-1 `create` provisions its own database and keeps drafts inside the new private workspace; it does not copy existing drafts. Keep drafts private and back them up before experimenting. Never put credential values into target addresses, MCP URLs, Skill instructions or draft state. AI profiles store only a credential reference; the value is resolved for the single owned request from operator-managed process environment and is never returned or logged. Corrupt existing state must be surfaced, not reset silently.

S01 scenario histories use a separate file beside the effective draft path, with `.scenarios.json` appended to its filename. The registry holds at most 100 scenario identities and 10 immutable versions per identity. Target/profile snapshots and SHA256 bind each definition; the hash is consistency checking, not authenticated provenance. PCAP fields are declared metadata only. Stale or unacknowledged saves preserve a read-only draft with explicit GET retry, close and discard/reopen controls; no write is automatically replayed.

Scenario storage failures retain at most one 16 MiB managed candidate plus a fixed 4 KiB recovery receipt and deny further saves. Valid history stays readable; GET retry and closing/discarding an editor do not clear storage quarantine. A fresh process may resume a fully verified CLEAN registry with an empty holding directory without a ticket. Other failures require explicit offline inspection and bounded no-overwrite archival, with `--accept-current` available for reviewed incomplete material. See `docs/SCENARIO_STORAGE_RECOVERY.md` for English/Korean commands, one-use startup handoff, interruption handling and the separate per-invocation archive bound. This is not automatic replay, deletion or a power-loss guarantee.

This build defaults to loopback development. It has no production login or RBAC. The only documented external-development exception keeps Vite/API loopback-bound behind an authenticated TLS reverse proxy as sole ingress; direct public/LAN/tunnel exposure remains unsupported. The draft registry and process-local confirmation registry support one API process; every owned Uvicorn launch pins one worker. Draft registration and context preview never fetch MCP endpoints; only the exact authority-gated, operator-confirmed MCP actions may contact them.

## Verification

The [local Runs gates](docs/S02_VERIFICATION_STATUS.md#canonical-local-gates)
require the preloaded PostgreSQL image. `make test-runs` includes fresh Node
parity. `make test-e2e` rebuilds the UI and runs the ordinary browser suite,
dedicated Chromium checks and supervised database pipeline serially. Use
`make test-e2e-web` for just the Docker-free browser suite. The classification
target `make test-runs-classify` is not an acceptance result.

For the current Phase-1 scope, run `make test-phase1`, `make test-web`,
`make lint` and `make build`. The dedicated real-browser/operator procedure is
documented in `docs/PHASE1_LOCAL.md`; the full old S02/W2 targets are not replaced
or silently marked passed. The checkpoint description below is historical.

For this S02 checkpoint, Web unit tests, lint, type checking and build are the
included verification scope. Run `make setup`, `make test-web`, then the Web lint,
typecheck and build scripts. The historical full-stage commands below include
backend/browser gates that are **not accepted or executed for this checkpoint**;
some retained backend/browser probes still require campaign-specific inputs.

```sh
make test
make lint
make build
# First use if Chromium is not installed:
cd web && npx playwright install chromium && cd ..
make test-e2e
```

Browser tests start their own API/UI on loopback ports 5182/5175, use unique state under the configured `TMPDIR` (or project-owned cache), and never seed the development workspace. They do not reuse existing services. Source unit fixtures are test-only. Browser receipts and screenshots are retained under `.hermes/artifacts/ui-01/browser/`; deployment/device/physical-screen-reader acceptance is not implied by those tests.

See `docs/UI_IMPLEMENTATION_CONTRACT.md` for the historical UI-01 contract and `docs/AI_SETTINGS_CONTRACT.md` for the AI-02 extension, exact API and acceptance criteria. Korean usage instructions are in `docs/UI_GUIDE_KO.md` and `docs/AI_SETTINGS_GUIDE_KO.md`; historical UI-01 verification scope and evidence locations are in `docs/UI_VERIFICATION.md`. No commit or push is performed without an explicit request.

AI-02 configuration validation and review coverage are documented in `docs/AI_SETTINGS_VERIFICATION.md`; pinned cross-runtime text semantics and generated-data maintenance are in `docs/AI_SETTINGS_COMPATIBILITY.md`.

The current sequential development and per-stage commit contract is `docs/IMPLEMENTATION_CAMPAIGN.md`. S01 behavior and acceptance criteria are in `docs/stages/S01_SCENARIOS.md`; Korean scenario instructions are in `docs/SCENARIOS_GUIDE_KO.md`. Stage verification records distinguish isolated browser acceptance from active-service, real-model and physical-device tests.

S01 implementation, independent review, failure/recovery coverage and verification limitations are recorded in `docs/SCENARIOS_VERIFICATION.md`.
