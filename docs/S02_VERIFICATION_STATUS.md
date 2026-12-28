# S02 verification status

The original full S02 remains **unaccepted/deferred**. The separately approved
supervised single-run OFFLINE Phase 1 is complete; see `PHASE1_ACCEPTANCE.md` and
`PHASE1_LOCAL.md`. Historical checkpoints are preserved below, separately from
the narrower follow-up checks. They are not the Phase 1 acceptance list.

The [alignment decisions and verification criteria](S02_CONTRACT_ALIGNMENT.md) separate
behavior differences from narrower scope and missing evidence. They do not
replace the original contract or the independent R01 decision.

The [W2 entry review](S02_ACCEPTANCE_PLAN.md#w2-entry) maps the nine deferred
rows to existing observations at the tree committed as `6c241bb`. In particular,
W1 includes real outage, retry-exhaustion and deadline cases. The gaps concern
what those cases do **not** establish together. No new fault campaign ran.
The [interruption record](S02_ACCEPTANCE_PLAN.md#w2-allowance) establishes the
provider block, not how many W2 executions or corrections remain. Historical
receipt paths below are not evidence that those files exist in this checkout.

## Canonical local gates

Use an isolated checkout with the [locked dependencies and pinned local image](DEV_SETUP.md).
Run the gates serially. Keep JUnit, private browser data and the referenced invocation
directories together. Neither command is an authorization to use active services.

- `make test` includes `make test-runs`. The latter checks the local image ID without
  pulling it, runs the whole Runs pytest suite, then invokes `npm --prefix web run test:runs-parity`.
  The [gate](../tools/runs_gate.py) requires the unique passing producer in this run's
  `implementation-evidence/test-runs-<id>.xml`, the same invocation ID and wire digest,
  no skips, and the matching Node JSON receipt beside it. The [Node check](../web/tests/runs-parity/capture.parity.ts)
  uses the Chromium decoder inputs, including the actual HTTP bytes, separate controls
  and frozen rows. `make test-web` still runs independently without that private capture.
- `make test-e2e` checks local prerequisites, rebuilds `web/dist`, runs `make test-e2e-web`
  and waits for its API and UI to exit. The dedicated launchers then run A16 with a
  **new** producer, A17 and A19 against that capture, and A04/A18 with fresh owned
  PostgreSQL fixtures and selected workers. The log prints a new private temporary
  directory containing `client/` and `pipeline/`; preserve it before temporary cleanup.
  The ordinary suite and these records are separate. Never add parser rows or
  browser replays to the pytest total.
- Hosted CI uses `make test-e2e-web` and `make test-runs-classify`. The latter runs
  Runs pytest, including owned PostgreSQL tests when available. It permits prerequisite
  skips without failing the job and does not run Node parity.
  The manual [dedicated workflow](../.github/workflows/runs-executed.yml) checks its
  preloaded image and runs both strict targets. A successful local command does not
  establish a hosted run, deferred worker fault coverage, or active acceptance.

The automatic daemon is **not** the selected worker. Both modes now classify
40003 and 08007 as uncertain after a mutating COMMIT. The selected worker exits;
only the automatic candidate can reconnect after confirmed retirement and read
the affected ID first. The [coordinator tests](../tests/runs/test_supervised_worker.py)
use a driver model, not a real [§7.1](stages/S02_RUNS.md) fault campaign. The [D1, D2 and D4 decisions](S02_CONTRACT_ALIGNMENT.md#worker-entry-decisions)
confirm the mode boundary and required behavior, not daemon compliance or
permission to resume. The [D3 and D5 decisions](S02_CONTRACT_ALIGNMENT.md) apply to the
shared app, not retroactively to the frozen contract. The owned A01 process runs
closed. The separate [ASGI authority matrix](../tests/api/test_offline_authority.py)
uses test-local flags and invalid JSON on legacy endpoints to observe admission to
validation only. No external effect or operator approval is exercised.

## Local release checks

Run [the A20 checks](../tests/runs/test_offline_release.py) from the checkout
root, separately from any other pytest job. Use the locked environment, the
cached harness image and a short private temporary root. Keep the JUnit file
and its referenced invocation directories private. Do not supply a database
URL, a running service or an existing container.

    # Choose a new private receipt path. A blocked or skipped case is not a pass.
    uv run --frozen --offline pytest -q tests/tooling/test_blocked_classification.py tests/runs/test_harness.py tests/runs/test_offline_release.py --junitxml="$OUT/release.xml"

**Ownership and failure.** `release_isolation_directory` identifies three
separate test directories. One owner creates a container and anonymous volume
without starting PostgreSQL. Its private Unix listener records whether any
connection reaches it. A contender using the same name and labels must stop
at the name check, without creating, adopting or removing anything. The
fixture rejects attempts to connect to the unregistered endpoint before the
native driver or socket call. Another owner writes and reads a value in its
own PostgreSQL fixture, then raises a deliberate exception. Its original error
must survive cleanup. Compare the sentinel metadata and volume linkage before
and after that cleanup; only the sentinel owner then releases its resources.
The [journal checks](../tests/runs/release_readback.py) compare child start and
reap identities, command targets, create receipts, revalidation and the exact
container and volume absence lookups. Negative controls alter copies, never
use journal text as permission to run a command. The existing harness tests
cover additional signal and failure cases; modeled custody loss is not a
real lost Docker acknowledgement.

**API shutdown.** Each `release_directory` belongs to a separate local
[probe](../tests/runs/offline_release_probe.py) process. It uses the application's
ASGI lifespan and request routes with an owned PostgreSQL socket, not a new
network listener or a deployed API. The clean control reads the empty list
and waits for actual retirement. The mixed case holds an S01 file read through
the request deadline, delays return from a completed SQL call and a local
close, and injects a close error with an open handle. These are controlled
barriers, not database outages or worker faults. Four charged operations
produce `RUN_BUSY` before shutdown. During the single shared one-second grace,
after lifespan failure and after releasing the barriers, fresh list and
admission requests must return `RUN_DB_UNAVAILABLE` instead.

Compare `shutdown.json` saved before release with the one stderr diagnostic
in `diagnostic.jsonl`, the ASGI outcome in `result.json` and the process record
in `launch.json`. The mixed diagnostic must retain four operations: one source
pending, two DB pending and one unconfirmed disposal. The lifespan reports
`shutdown.failed` with `S02_DRAIN_INCOMPLETE`. After late finalizers only the
unconfirmed handle remains charged. No second close or reinitialization is
allowed. The original source and all five tables remain unchanged. The probe
can exit successfully **because it observed the failure**; neither this exit
nor subsequent fixture cleanup is a clean API drain. The probe does not kill
the API on request timeout or exercise rescue of a permanently stuck process.

**Still open.** These local checks do not close [the full matrix](#what-carries-forward).
Deferred W2 paths, the integrated final producer, review and exact-commit
checks on that candidate remain separate. Active verification also needs
explicit authorization, a persistent owned PG16 socket and schema, backup and
preservation checks, listener ownership, and a supervised API and worker
lifecycle. No test fixture grants authority to access active storage.

## Keyboard and layout

Use the [A16 prerequisites](#client-wire-and-receipt-checks). For the dedicated
matrix, run the following from the checkout root in a separate invocation:

    # Use a new private output path outside the checkout. Add --recovery-ui for A17 too.
    .venv/bin/python -B tests/runs/verify_client_wire.py --output "$OUT" --layout-ui

The [controlled Chromium matrix](../web/e2e/runs-layout.case.ts) exercises the
current application in English and Korean at 1440×1000, 1024×900, 390×844 and
780×380. The producer captures ordered event pages at the matching transitions
and compares them with PostgreSQL before moving on. The browser replays the
captured bodies, including some original acknowledgement bodies as detail reads.
It uses a closed test workspace, controlled list pages and a paused application
clock. No browser mutation, new worker transition or elapsed deadline is proved
by this replay. The [readback](../tests/runs/layout_readback.py) checks each
case and viewport against the same invocation's capture, including the hashes
of the detail and timeline replies, storage changes and the application bundle
identity shared by the cases. Inspect `layout/results.json`, the case JSON
files and the viewport captures under `layout/pw-*`.

Tab travel and focus restoration are separate from [literal measurements](../web/e2e/runs-layout-checks.ts).
The latter center noninteractive values for inspection, compare visible UUID and
digest fragments, and use arrow keys from the start of the long objective to
cover its rendered text. Checks include the maximum S01 record, all Run states,
requeue, chronological events, a full history page and page changes, a stale
detail, pending reads, receipt retirement and scrolling the complete record.
The progress values are durable counters, not packet rates or defense results.

Separately, `make test-e2e` runs the [S01 acknowledgement regression](../web/e2e/runs-library.spec.ts)
and [Runs, Agent and Campaign checks](../web/e2e/runs-locks.ts) with the ordinary
isolated development API. The fixture seeds local drafts, the browser saves a
new version, and the test checks the acknowledgement against immutable history.
The subsequent navigation is GET-only. It compares both versions on Runs,
checks the explicit unconfigured history error and disabled controls, opens the
Agent assignment disclosure and checks the campaign dialog and Escape return.
The workspace and both stored versions must remain unchanged during navigation.
This is not the PostgreSQL-backed [A18 check](#supervised-browser-pipeline), a
screen-reader audit, authorization for LIVE execution or full-stage acceptance.

## Supervised browser pipeline

The [A18 opt-in check](S02_RUNS_UI.md#a18-supervised-browser-check) uses
Chromium, a loopback Uvicorn process and a fresh private PostgreSQL database
per case. The [launcher](../tests/runs/verify_replay_ui.py) records source and
build hashes, checks an in-memory rebuild against the served build and checks
the inventory after each case. It runs the new cases and the A04 loss orders
with the captured 8192-byte S01 version unavailable (EN) or corrupt (KO).
The loss points are on the browser delivery path, not uncertain SQL commits.

The [supervisor](../tests/runs/offline_pipeline.py) independently reads the
queued request, snapshot, job, events, result table and quota. It requires the
same selected ID, queued bytes, rendered detail and cleared receipt before
launching a separate one-shot worker for that ID. Pre-claim cancellation needs
no worker. After the UI observes a terminal state, the supervisor reconstructs
the public detail and events from PostgreSQL, checks the expected manifest or
absence of a result, and reads all tables again after the browser exits.
`SUCCEEDED` means preparation only: `NOT_EVALUATED`, with null measurements
and defense verdict. No state changes are expected from reopening history.

Review `source.json` and `summary.json` alongside each case's `http.jsonl`,
`sql-*` snapshots, browser frames, trace, `chain.json`, drain and retirement
receipts. The [comparison](../tests/runs/pipeline_observations.py) distinguishes
successive fetches of the same URL. In `held`, the harness takes A's ID from
the committed response before the page receives it. The page requests that ID
with no checkpoint. The harness holds the actual reply until a separate recovery
clears A with cancelled B selected. Compare `cleared.json` and `settled.json`
after the older response is consumed: no extra dispatch, write or focus loss.
With B still selected, the browser
substitutes an earlier queued B, a foreign A and malformed JSON one at a time
**only for the consumer**. Each must mark B stale without replacing its verified
terminal data or changing storage. An explicit unmodified read clears stale.
The corresponding HTTP replies must all match the actual cancelled B.

This is not proof of cancellation during work, failure or outage recovery,
held API cleanup under saturation, worker SQL-abort recovery, W2, layout or
full S02 acceptance. The dedicated launcher runs after the ordinary suite in `make test-e2e`.

## Browser recovery and observation

Run `.venv/bin/python -B tests/runs/verify_client_wire.py --output "$OUT" --recovery-ui`
from the root with the [A16 prerequisites](#client-wire-and-receipt-checks).
The opt-in launcher runs A16 first and uses that invocation's capture for A17.
The [browser harness](../web/e2e/runs-recovery-harness.ts) builds the current app
in memory and loads `/runs` in a new Chromium context per case. All HTTP is
intercepted. It reuses captured details and errors, supplies a closed workspace,
and constructs controlled lists, timelines, new request bindings and negative
replies. The A17 tab never sends a mutation to PostgreSQL or a live service.

The [storage matrix](../web/e2e/runs-recovery-faults.ts) exercises both languages.
It records the session key at fetch dispatch and compares storage before and
after reads, initial saves, updates and removals, including throws on either
side of the effect. It distinguishes a missing key, blocked access, malformed
or oversized data, wrong versions and digests, and foreign or advanced records.
Only the initial tab is seeded. A reload must use the surviving bytes, not
a reconstructed in-memory checkpoint. A failed removal cannot be retried by
background polling or a storage recheck; another explicit verified read is needed.
If the preceding checkpoint write also failed, both warnings remain visible
and automatic writes stay suspended until a successful explicit storage recheck
or retirement of that receipt.

[View checks](../web/e2e/runs-recovery-views.ts) distinguish saved request and
Run ID selectors. An ordinary response that matches a live receipt is discarded;
the view's explicit retry uses the saved selector only for that receipt epoch.
The previous observation survives invalid direct input and scoped receipt clearing.
Selecting the same Run from history adds the row's immutable identity to a
direct lookup without resetting the observation or its polling budget.
The [race checks](../web/e2e/runs-recovery-races.ts) delay and drop responses
across selection, locale, unmount, clearing and a new submission. An unrelated
verified Run can be cancelled explicitly without adopting the held receipt.
For the same Run a replay acknowledgement alone cannot lift a stale state.
Cancellation eligibility is checked again when the serialized turn starts.
The browser clock controls the 10-second request and 300-second view budgets;
it does not accelerate the separate worker deadline test.

The launcher checks `recovery/results.json` and per-case records for both locales,
matching browser version, capture and asset digests, and no skips or retries.
This is controlled UI evidence, not the A18 real transport/worker chain, A19
layout acceptance or an ordinary `make test-e2e-web` case.

## Client wire and receipt checks

From the checkout root run `.venv/bin/python -B tests/runs/verify_client_wire.py --output "$OUT"`
with the project dependencies, owned Docker fixture and matching Playwright Chromium
installed in the local browser cache. Set `OUT` to a new absolute directory outside
the checkout under a private parent. The launcher and dedicated config refuse
remote browser endpoints. The launcher uses an environment allowlist, a bounded
producer and browser run, and separate process retirement records.
Run separately from other pytest jobs. The [launcher](../tests/runs/verify_client_wire.py)
requires the new non-skipped producer test's JUnit property, not the newest file on disk.
The ordinary browser suite does not run this dedicated check.

The [producer](../tests/runs/offline_client_probe.py) records loopback HTTP bodies
for all six Runs operations, seven states and the Runs error codes. A supervised
worker prepares one selected Run. PostgreSQL request, snapshot, events and result
bytes are checked independently of the browser. SQL fixtures supply the claim,
failure, elapsed deadline and quota damage cases. Requeue uses explicit reconciliation;
the uncertain cancel loses its acknowledgement after commit. A missing socket is
not an outage test. An invalid private registry and a refused symlink exercise
the two S01 read errors on new requests. The OFFLINE endpoint refuses a LIVE request before admission.
The Runs client now expects the server's exact 409 `LIVE_NOT_AVAILABLE` message,
not the old draft message. This changes no execution authority.

The [parser replay](../web/e2e/runs-client.case.ts) checks source digests and feeds
the same bytes to Node and an in-memory build of the client in Chromium. It records
ordered labels, hashes and verdicts in `parity.json`. Fresh HTTP, [synthetic
controls](../web/e2e/runs-client-controls.ts) and the unchanged frozen corpus remain
separate. Controls cover malformed input, status/code and selector mismatches,
closed fields, byte limits and recomputed hashes. Six extra SQL copies of the
worker publication each break one digest or link. Compare their actual HTTP 503s
with the corresponding synthetic invalid details and independently repaired
positive controls. A self-consistent alternate source
can pass an unbound parse but must fail against a saved request or a pinned list.

The [receipt checks](../web/e2e/fixtures/runs-client.ts) compare independent canonical
bytes at initial, queued and successful checkpoints across Chromium reloads. The
8,192-byte source stays outside the 2,048-byte receipt. A [separate path model](../web/e2e/fixtures/runs-checkpoints.ts)
checks counter tuples and transitions using representative timestamps. A cancellation
finishing later than its request requires a reachable prior cancellation intent,
even when its counters alone match an immediate cancellation. Tests cover
direct and stale-list observations, requeue, equal-count conflicts, terminal changes
and identity checks at dispatch and settlement. The latter use controlled client
callbacks, not network races. A routed parser document and real session storage do
not substitute for the A17 UI and storage-fault cases, W2 or final integrated acceptance.

## Manifest reproducibility checks

The [A14 matrix](../tests/runs/manifest_cases.py) covers replay with and
without an asset declaration for TCP, UDP and DNS, plus HTTP with k6.
It crosses the allowed action, delivery and detection combinations with
every subset of optional resource stops and every legal evidence subset.
The [pure tests](../tests/runs/test_offline_manifest.py) also permute each
evidence list. These categories do not exhaust numeric values or text.

The [supervised test](../tests/runs/test_offline_worker_manifest.py) splits
the matrix across 60 fresh owned databases, 12 pairs each. Each former batch
of 24 pairs is split in half to keep the 60-second child limit. The second half
restarts local registry revisions but keeps the original category-specific
numeric inputs. This changes per-database history size, not the 720 categories
or the 1,440 first attempts. The [probe](../tests/runs/offline_manifest_probe.py)
creates each scenario through the loopback API, with the evidence roles in
reverse matrix order. Two distinct request IDs capture identical snapshot
bytes. A separate `--run-id` process handles each Run, newer sibling first.
An independent SQL reader checks that no other job, event or result changes
during publication and that every captured input stays intact. The stored
result must match the test encoder, both detail lookups, and the sibling's
result byte for byte. Event responses are checked against PostgreSQL. The
HTTP recorder alone is not worker evidence: the probe also checks the child
exit, process retirement, committed result and API shutdown.

The result is preparation only: `NOT_EVALUATED`, null `defense_verdict`
and `measurements`, and ordered `NOT_INGESTED` requirements. A declaration
does not verify a PCAP. No asset, traffic or measured evidence is needed.

Both publications are **first attempts on different Runs**. Once per batch,
the probe also selects a completed Run again and requires exit 69 with no
database change. A separate in-memory check varies attempt, generation and
owner metadata over the same stored bytes; it creates no lease. Neither
check proves a second claim on one Run, daemon recovery or W2 acceptance.
Final Node and browser producer parity is separate.

## Storage integrity and disposal checks

The [A15 tests](../tests/runs/test_offline_integrity.py) use an isolated
ASGI process and a fresh owned PostgreSQL instance per case. No operator
database, external target, daemon or automatic recovery is involved.

**Privileges and invariants.** The [authority probe](../tests/runs/offline_integrity_probe.py)
checks effective grants on all six tables. It distinguishes permission
denials (`42501`) from trigger refusals (`23514` with the expected trigger
message) and named constraint failures. A selected worker creates the real
terminal result. Owner-role trials exercise insert-only triggers rather
than stopping at the runtime ACL. An uncommitted nonterminal job tests
first-start and first-cancel protection without the terminal guard masking
either check. The trials roll back; the five data tables are unchanged.

**Corruption.** The [record probe](../tests/runs/offline_records_probe.py)
inserts SQL-only copies of a completed Run alongside a valid control. No
trigger is disabled. Cases include malformed bytes, noncanonical request
bytes with a matching hash, mismatched digests, inconsistent links and
modified result content with a recomputed digest. Detail, request lookup,
bounded list, events, same-key replay and cancel reject the affected row
with the exact `RUN_STATE_CORRUPT` error. A separate reader compares all
five tables after every request. All six control responses remain byte-for-byte
identical after the damaged rows are present.

**API cleanup.** The [disposal probe](../tests/runs/offline_disposal_probe.py)
checks independent visibility before and after a real commit or rollback.
The pre-commit lock error is injected, not measured contention. The driver
returns late after rollback or pauses before close. A 429 refusal stays
a refusal, and a committed 202 stays registered. Cleanup preserves the
original error or absence of an error. The slot remains charged
past one second. Close raises either after closing the real connection
or before doing so. Only the former retires the operation. In the latter
case the isolated API reports `INCOMPLETE` with one unconfirmed handle;
test process exit and fixture cleanup are not a clean application drain.

**Supervised scope.** The [worker probe](../tests/runs/offline_worker_disposal_probe.py)
checks actual `--run-id` exits for missing configuration (78) and a quota
inconsistent with the committed job (75). Separate child processes run
the supervised coordinator with **modeled handles and no database**.
They check preservation of the primary error, rollback and close outcomes,
single acquisition and closed diagnostics. Return and interpreter exit
markers distinguish forced exit 75 from a normal `SystemExit(75)`.
They do not establish real worker driver failure handling, daemon reconnect
or non-overlap under W2. Those requirements remain deferred.

## Read consistency and recovery checks

The [A13 cases](../tests/runs/test_http_producer.py) run on loopback HTTP
against separate harness-owned PostgreSQL databases. The evidence is for
OFFLINE API reads, not daemon recovery, browser behavior or S02 acceptance.

**Concurrent pages.** The [page probe](../tests/runs/http_page_probe.py)
pauses the reader after the real quota read. A separate API commits new
Runs and cancellations. An independent SQL connection sees the commits
while the original reader is still in its read-only transaction. Each
page reflects one snapshot. With `through=5`, the walk returns ordinals
1–5 once, but a change to ordinal 4 before page two is visible on that
page. A fresh request without `through` sees all seven. A cancellation committed
during an events GET appears only on the next read. The probe checks the
full responses, including totals, cursors, exhausted pages and resumption
from the last sequence. Separate existing tests cover the 128-Run limit
and longer SQL-seeded event histories.

**Readiness.** The [read probe](../tests/runs/http_read_probe.py) gets 503
for all four GET families before migration and confirms that no schema was
created. After explicit migration, the same requests yield an empty 200
list and three 404s. With a retained Run, separate API processes exercise
missing configuration, a driver blocked before application import and a
mismatched durability observation. Health still responds with 200, but
all four Run reads return 503. Only the observed setting is
changed in the test process, not PostgreSQL durability. The migration CLI
without configuration refuses with exit 78.

**Outage and recovery.** The [outage case](../tests/runs/http_producer_probe.py)
warms all four reads on a queued Run. A second API cancels it and adds
two Runs, so every warm response differs from the committed state.
While the owned database is stopped, the warm and newly started APIs each return 503
`RUN_DB_UNAVAILABLE` for 12 GETs: list, detail, request lookup and events
with prior, unseen and missing identities or distinct list queries. After
restart on the same volume, both the original API and a fresh process
match the pre-stop SQL state, including the enlarged list. The five
tables are compared before and after every recovery GET. One Run is
`CANCELLED`, one is `TIMED_OUT`, and one remains `QUEUED` past its deadline.
The latter two use an aged SQL fixture, not a 300-second wait. The only
post-restart cancellation replay is an explicit control after both
read-only passes. No worker runs in this check.

## Capacity and retirement checks

The [A11 tests](../tests/runs/test_offline_capacity.py) use the OFFLINE ASGI
app and a fresh owned PostgreSQL database for each case. The separate
[loopback HTTP check](../tests/runs/http_caps_probe.py) fills the queue and
the retention limit through ordinary creation and cancellation.

**Last place.** The [admission probe](../tests/runs/offline_capacity_probe.py)
aligns four distinct requests on four database connections after capture
and before the real quota lock. With 15 unfinished Runs, one is admitted
and three get 429 `RUN_QUEUE_FULL`. With 127 retained and 15 unfinished,
the winner fills both limits; retention takes precedence and the other
three get 409 `RUN_RETENTION_FULL`. A fresh request is still denied. The
winning key replays without another reservation and losing keys are absent.

Independent SQL reads check the five tables. Cancellation, successful
publication and an explicitly supplied preparation failure free unfinished
capacity, not retained space. At 128 terminal Runs, 8,388,608 bytes remain
reserved. Two real lease renewals must advance the selected lease without
appending events. This uses worker transition functions with a single
selected claim at a time, not a daemon or a concurrent-worker test.

**Process slots.** The [custody probe](../tests/runs/offline_custody_probe.py)
holds four running source futures, two running and two queued futures, or
two post-commit closes and two rollback completions. The queued case uses
two test-only thread gates. The source hold follows the real S01 read; the
rollback hold follows the native rollback. After cancellation or response
completion, waiting longer than one second does not refund any of the four
slots. The fifth request must get 429 `RUN_BUSY` without another connection,
source submission or retained task. Retiring one owner permits one replacement.
Its close is held while another request is refused. All handles then close
once and shutdown reports `CLEAN`.

**D7 — per-operation cleanup observation.** The [API manager](../src/aiddos/runs/lifetime.py)
selects the business response before retirement. At `Operation.retire()` entry
it starts one monotonic one-second window covering the remaining source, connect,
driver, rollback and close work together. A timer records `STILL_HELD` without
cancelling work, releasing a slot or extending the response deadline. Before the
cutoff, confirmed disposal records `RETIRED`; a completed cleanup with unknown
or open disposition records `UNCONFIRMED` and keeps the slot. Late retirement
can release the slot but never change the original observation. Callback delay
cannot move the cutoff. The API manager retains the last four immutable records
(times and outcome only). There is no new HTTP field, log line or worker timer.
This is separate from the shared shutdown grace in [A20](#local-release-checks).

`test_staggered_cleanup_observation` starts one registration (202, held before
close) and one missing-ID read (404, held after the native rollback), in both
orders. The [probe](../tests/runs/offline_custody_probe.py) timestamps entry
independently and performs a non-cancelling wait. It compares each product
record to the response, cutoff, actual observation and release times relative
to a common monotonic origin. Both responses must arrive before the earlier
cutoff. Both slots stay charged at that cutoff. Releasing the later request
first must retire it within its own window. Only then does the probe release the
first. The independent SQL snapshot must not change. [Boundary tests](../tests/runs/test_cleanup_observation.py)
also exercise a delayed event loop with a controlled observation clock; these
are distinct from the real-time ASGI and PostgreSQL observations.

**Bounds.** The [size probe](../tests/runs/offline_size_probe.py) separates a
real maximum scenario and request from SQL-only checks that always roll back.
Where a valid record cannot naturally fill a response, injected serialization
padding tests the size guard, not a new legal schema. The [Web stream tests](../web/src/pages/runs/capacity.test.ts)
use valid JSON with whitespace to exercise exact limits and one-byte excesses
on detail, list, event and error responses. The longest normal trace in the
Web state grammar has 14 events; the database reserves 16 positions, not
16 reachable transitions. These are not W2 or browser fault acceptance.

    # Run serially with the pinned harness image available.
    uv run --frozen pytest -q tests/runs/test_offline_capacity.py tests/runs/test_http_producer.py::test_http_natural_16_unfinished_128_retained_and_full_pagination
    npm --prefix web test -- src/pages/runs/capacity.test.ts

## S01 preservation checks

The [A01 regression](../tests/runs/test_offline_preservation.py) runs the
closed ASGI app with an owned PostgreSQL database and a private two-version
scenario. The [probe](../tests/runs/offline_preservation_probe.py) selects
version 1 while version 2 is current. It never uses a caller's draft or
recovery directory. Each case has its own process and database.

| S01 state before Run admission | What must survive |
|---|---|
| `CLEAN` | The original coordinator, normal save eligibility, draft and audit, both versions and the clean receipt. |
| `PREPARED` | An injected failure at S01 publication leaves two pending names for the same candidate. Valid history is readable, but the original coordinator still refuses writes after S02 shutdown. |
| `READY` | Only the fixture setup retires the writer and explicitly archives the failed save. The new app holds the valid one-use ticket. Admission still recognizes it after S02 without consuming it or replaying archived data. |

At each checkpoint the probe compares the registered methods and paths,
the four closed legacy POST denials, health, workspace, scenario list and
history. It checks file bytes, identity and metadata, including pending
entries, the archive and an unrelated sentinel, plus the coordinator, lock,
quarantine and ticket. The sequence covers all six OFFLINE Run method/path
pairs, refusals, replay and conflict, queued cancellation, recovery by request
ID after a real commit with injected acknowledgement loss, and one supervised
worker completing the recovered Run.

The [registry barrier](../tests/runs/offline_capture_probe.py) interrupts a
real read by ASGI cancellation, disconnect, deadline expiry and shutdown.
The last intentionally reports `INCOMPLETE` while the reader owns the lock
and descriptor. Releasing the reader lets the original thread finish both
finalizers; it does not retroactively make that drain clean. A separate
close-then-error case checks that a reused descriptor remains usable.

The [S01 source check](../tests/tooling/test_s02_s01_baseline.py) reads the
historical Git tree and parses the route decorators and error table without
running the old application. It checks the [probe's expectations](../tests/runs/s01_legacy.py)
against that source. The probe itself needs no Git access. It checks the exact
closed response status, JSON fields and `no-store` from the first request onward,
not just consistency with the first observation. [D3](S02_CONTRACT_ALIGNMENT.md)
keeps the current LIVE message only. A different historical message remains a
recorded difference, not a second accepted response.

D5 keeps one store in the shared app. During OFFLINE requests the probe checks
the exact store, coordinator and lock at history entry, and the read-only registry
descriptor under that lock. It rejects ticket access and calls to write or recovery
admission methods even when no file changes. Replays and idempotency conflicts
for committed requests, GETs and queued cancellation do not reopen the registry.
A new request with a mismatched digest reads it once before `RUN_SOURCE_CONFLICT`.
The separate post-request checks of manual S01 save eligibility run outside
the Runs observation window.

    # Use a checkout with the original Git history and the pinned local test image.
    make test-tooling
    uv run --frozen pytest -q tests/runs/test_offline_preservation.py

The original [S02 baseline](stages/S02_RUNS.md#1-product-outcome-and-compatibility)
predates the operator-gated runtime. Compare the S01 Git blobs and the
pre-change checkout separately. Earlier commits already changed some files,
the LIVE refusal text and workspace capabilities and skills. The inherited
route pairs, closed status codes and error identifiers remain present. This
does not claim byte identity to the historical product, execution under open
authorities, or coverage of the deferred W2 and browser fault matrices.

## Queued Run restart checks

The [A02 regression](../tests/runs/test_offline_repository.py) follows one
OFFLINE request through four separate API processes. No worker is started.
The [probe](../tests/runs/offline_durability_probe.py) saves the actual HTTP
bodies and reads PostgreSQL through fresh connections, not the API decoder.

| Phase | Required observation |
|---|---|
| Create | The POST returns 202. Before the first Run lookup, a read-only repeatable-read transaction sees one input, one unclaimed `QUEUED` job, one initial event, no result and one 65,536-byte reservation. |
| API restart | The previous API has drained and exited. Stored bytes match before the replacement API starts. The PostgreSQL start time is unchanged. |
| Database stopped | A fresh API returns 503 `RUN_DB_UNAVAILABLE` for the known request ID. The probe does not resubmit while storage is unavailable. |
| Same-volume restart | The harness checks the same container and data volume. PostgreSQL has a different start time. An independent read compares the stored request, snapshot and event bytes with the originals before another API starts. |

In each available phase the probe checks both ID lookups, the list and the
event page against the captured S01 version and the SQL record. After each
restart it checks storage again before replaying the original POST. Both
replays return 200 with the original detail. After shutdown the five tables
still match, with attempt and generation zero, no lease and the original
deadline. The draft and registry files retain their original bytes.

    # With the pinned test image available, from the checkout root.
    uv run --frozen pytest -q tests/runs/test_offline_repository.py::test_offline_actual_http_process_and_same_volume_restart

This is a quiescent restart test. It does not establish power-loss recovery,
database loss during commit, worker recovery or acceptance of the full stage.

## Registry capture checks

The A03 capture/append and A04 replay tests bind each private `handoff.json` to
its child result and the JUnit `handoff_sha256` property. Check the exact file
bytes, including the final newline, and the case-specific `probe_source` before
using the result. The inventory includes the root `Makefile` that supplies
`runs-migrate`. The child checks the inputs before admission; the parent
compares them again after exit. These checks cover source files at those
boundaries, not changes made and reverted between them. Older handoffs that
only list product Python files do not provide the additional evidence.

Use the JUnit file printed by `make test-runs` for the full suite. For the
individual commands below, set `OUT` to a new private directory outside the
checkout and retain the `evidence_directory` trees referenced by the XML.

The A03 regression in [the admission suite](../tests/runs/test_offline_repository.py)
uses in-process ASGI requests, a real S01 registry and an isolated PostgreSQL
database. It tests two sides of the snapshot boundary, not W2 or full S02
acceptance. Run the following from a prepared checkout:

    # Select the capture tests without overlapping another pytest process.
    uv run --frozen pytest tests/runs/test_offline_repository.py -k 'revoked_registry_read or capture_precedes_append' -q --junitxml="${OUT:?}/a03.xml"

**Revoked before admission.** The [reader probe](../tests/runs/offline_capture_probe.py)
pauses after the first byte of the real registry stream. This is not the
older `disconnect` case, which pauses database connection acquisition.

| Trigger during the read | What the test observes before releasing the reader |
|---|---|
| Cancel the ASGI task | Cancellation propagates before expiry, with no response frames. |
| Send `http.disconnect` | The receive callback supplies the disconnect. The test send callback observes 503 `RUN_DB_UNAVAILABLE` before expiry; this does not prove delivery to a disconnected peer. |
| Keep the connection open | The normal five-second deadline expires and the response is 503 `RUN_DB_UNAVAILABLE` without waiting for the reader. |

The probe checks the slot, lock and open file when the request ends and again
more than one second later, before releasing the reader. The source thread
closes the stream and descriptor and unwinds the lock. The valid late snapshot
is discarded. No further business SQL passed through `AsyncConnection.execute`
between the read barrier and retirement, and no mutation commit was issued.
This is not a trace of direct cursor calls or driver-internal commands. Lookup
by request ID returns 404; an independent connection sees identical inputs,
jobs, events, results and quota.

**Admitted before source loss.** The [append probe](../tests/runs/offline_snapshot_probe.py)
pauses a second request after validated capture but before its write transaction.
An API save changes the delivery threshold while the new request ID is still
absent from PostgreSQL. Admission retains the earlier revision. The test then
moves the fixture registry aside, supplies a corrupt replacement, or induces
write quarantine by failing a candidate write. A separate supervised worker
completes the selected Run with the original criteria. Its sibling stays
queued. Stored bytes match API readback, and the worker does not change the
observed source files or clear quarantine. This is preparation, not a defense
verdict. Final integrated evidence is still required at stage acceptance.

## Request replay checks

The [A04 admission probe](../tests/runs/offline_replay_probe.py) holds the
first request just before or just after the actual mutation commit. Unlike
the [Chromium check](S02_RUNS_UI.md#a04-recovering-a-lost-submission), this
in-process check delays the original ACK rather than losing it. Both use a
maximum-size scenario and test missing and corrupt registries separately.

- Before commit the by-request GET returns `RUN_NOT_FOUND`. An immediate retry
  can itself fail with `RUN_SOURCE_NOT_FOUND` or `SCENARIO_STATE_CORRUPT`.
  The first request can still commit. A second connection sees no partial rows.
- After commit an identical POST and both identity reads match the original
  detail bytes without reopening scenario history. A changed version under
  the same request ID returns 409 `RUN_IDEMPOTENCY_CONFLICT`. All five tables
  remain unchanged across those requests.
- Separate concurrent requests share one new binding and reservation in
  addition to the prior queued control. Queue-full and retention-full replays
  return the original bytes. The retention test uses seeded database rows,
  not a worker-driven demonstration of reaching maximum capacity.

    # Owned PostgreSQL required. Do not overlap with other pytest jobs.
    uv run --frozen pytest tests/runs/test_offline_repository.py -q --junitxml="${OUT:?}/repository.xml"

These are scoped admission and reload checks. They do not replace final
integration, the broader browser recovery matrix or deferred W2 work.

## Request rejection checks

The [A12 HTTP probe](../tests/runs/http_denial_probe.py) starts with one
real queued OFFLINE Run in a fresh harness database. It sends requests
serially over loopback to a separate Uvicorn process with outbound authorities
closed. The stage contract distinguishes **where** a request is rejected:

| Boundary | Expected result |
|---|---|
| New `/api/v1/offline-runs` | With valid HTTP framing and media type, malformed JSON, duplicate decoded keys, bad types or out-of-contract queries return 422 even for LIVE. A valid LIVE request returns 409, including at the exact 1024-byte limit. |
| Legacy `/api/v1/runs` | With LIVE authority closed, even empty or malformed POST bodies return 409 before body parsing. This says nothing about a separately authorized runtime. |
| Transport | A declared nonempty body on a GET returns 400. For the new POST, a missing JSON media type returns 415 and excess body size returns 413. Separate [ASGI controls](../tests/api/test_boundary.py) count receive calls for declared and incremental overflow, mismatched length and the 4096-frame limit. |
| State-dependent controls | A valid `through` beyond retained membership reaches storage before 422. An existing key with changed input returns 409 without reading S01. A fresh key with a mismatched digest or missing version requires a source read and returns 409 or 404 respectively. |

The API child records entry into `Manager.perform`, async driver connection
and `ScenarioStore.history`. The successful seed exercises all three; each
pre-admission rejection exercises none. The probe compares the wire bodies,
canonical request, snapshot and initial event against an independent database
read. It checks all five Run tables and the draft and registry bytes again
after API shutdown. The audit veto covers selected Python DNS, socket and
process-launch events, not every native syscall. Its synthetic self-checks do
not issue network requests. No worker or LIVE action is part of this test.

    # From the checkout root, with the pinned harness image available.
    uv run --frozen pytest -q tests/api/test_boundary.py::test_offline_rejection_read_boundary tests/runs/test_http_producer.py::test_http_rejections_precede_admission_and_outbound

## S02 closure order

The [M2-1 decision](IMPLEMENTATION_CAMPAIGN.md#m2-1) sets the order of work,
not a waiver. Start with the admission evidence below. The groups organize
the [open proofs](#what-carries-forward); the [original acceptance matrix](stages/S02_RUNS.md#10-acceptance-matrix--all-required-no-inherited-substitutions)
still governs each row. Do not count a partial witness as a closed row.
Use the [integrated candidate plan](S02_ACCEPTANCE_PLAN.md) to find the
representative tests and the evidence each one cannot replace. The
[worker mode comparison](PHASE1_WORKER.md#error-contracts-by-mode) is not
permission to start the legacy daemon.

| Review in order | Rows | What a reviewer still needs |
|---|---|---|
| Source and admission | A01, A02, A03, A04, A12 | Preserve the S01 source and denials. Correlate real HTTP, snapshot bytes, queue and reservation through capture cancellation, late reads, lost acknowledgements and same-key replay. |
| Ownership and publication | A05, A06, A07, A08, A09, A10, A14 | Separate the supervised cases from the deferred W2 proofs. Show claim exclusivity, stale-owner rejection, terminal atomicity, real outage and retry/deadline behavior, and repeatable worker results. |
| Capacity and storage | A11, A13, A15 | Account for retained and in-flight work through cleanup. Verify bounded concurrent reads, unavailable versus empty state, privilege limits, corruption refusal and disposal failures. |
| Client and integration | A16, A17, A18, A19 | Bind final HTTP bytes to Node and Chromium, including negative cases. Cover browser mutations, lost replies, receipt recovery, degraded storage, maximum content, keyboard access and both locales. |
| Release | A20 | Review the integrated candidate and verify drain, ownership and cleanup, all required gates, committed bytes and separately authorized active checks. |

**Later G2 evidence:** the [supervised durability check](PHASE1_WORKER.md#g2-supervised-offline-state-retention)
compared stored rows across a PostgreSQL restart **after clients and workers
exited**. This supplements the API-only restart evidence below. It does not
cover a lost database during commit, every terminal state or automated
recovery. The [W2 limits](#non-waived-limits) still apply. Ordinary browser
tests exclude `runs.spec.ts` (`web/playwright.config.ts:22`); neither their
success nor historical replay replaces the dedicated integration cases.

### Admission evidence at `edf254c` (2026-12-20)

In a clean detached checkout, `uv run --offline --frozen pytest tests/runs/test_offline_boundary.py tests/runs/test_offline_repository.py -q`
passed. The `m21-approved-tqDgOhFY` receipt retains the JUnit results and
owned database cleanup journals. These are [I1 checks](stages/S02_I1_ADMISSION.md#verification-and-evidence-boundaries), not W2.

| Observed | Still missing from this check |
|---|---|
| [Durability probe](../tests/runs/offline_probe.py) compared the queued detail over HTTP after API restart, saw 503 while PostgreSQL was stopped, then read by request ID and replayed on the same volume. | Decoded HTTP equality is not an independent raw SQL byte comparison for that same request. No worker was publishing during the restart. |
| A controlled hold inside the registry reader exercised timeout and incomplete shutdown. After release the source bytes were unchanged and the independent input count had not grown. | Shutdown did not demonstrate ASGI cancellation at that read. See the later [registry capture checks](#registry-capture-checks). |
| Concurrent identical requests yielded one 202 and three 200 responses. A separate injected error after a real commit yielded `RUN_COMMIT_UNCERTAIN` and a successful by-request read. | Neither case combines a dropped browser acknowledgement, unavailable maximum source and both 404/commit orders. |
| [Boundary tests](../tests/runs/test_offline_boundary.py) rejected malformed requests and denied LIVE before driver access. | Driver guards do not prove all malformed, legacy and cleanup cases against a real store. |

## M1-5 evidence and deferrals

The scope here is post-recovery **observation**, not full S02 acceptance.
“No new” and “prior” in this section refer to the M1-5 checkpoint only.
The local check uses the supervised worker from `d91a2d6` and the operator
handoff from `4684f35`. [Reproduction and limits](S02_RUNS_UI.md#m1-5-read-only-history-after-operator-recovery).

| Evidence | Result and limit |
|---|---|
| Frozen H1 + labeled mutations | All 5,259 ordered file/hash/verdict tuples agreed with the manifest in Node and Chromium. These are earlier inputs, not new HTTP responses. |
| [Portable normal wire](NORMAL_WIRE_VERIFICATION.md#current-promoted-receipt) | Before D7, the source mapping and reassembled projection matched. Node and Chromium accepted 12 recorded ASGI responses and rejected 39 synthetic negatives. These pages do not cover either post-lease reason. The D7 refresh is a separate parser check. |
| Controlled focus and geometry | 21 browser cases passed on retained inputs. The first attempt blocked dependency URLs outside the allowed Web paths. Moving the cache into the private checkout fixed the environment without relaxing the allowlist. |
| Fresh private HTTP | Two operator handoffs × two locales × three viewport widths passed. The 84 UI samples and 36 separate request-ID controls matched the shipped Node and Chromium decoders and the independent database-backed reference. The same three records per branch were observed repeatedly. |
| Check sensitivity | In a separate copy, replacing the displayed `LEASE_EXPIRED` reason with an incorrect literal failed the timeline assertion. The unchanged product passed. An earlier harness run counted local Vite socket attempts as unexpected; they remain closed, counted separately from foreign requests. |
| Redirect control | The first version of the test boundary allowed a page and a proxied API redirect to reach a second test-owned listener. Both are now marked as failures before navigation, with zero destination requests. This is a verifier fix, not an application change. |

### What carries forward

The historical statuses below remain intact. Each item here names the missing
proof needed for closure under [the original matrix](stages/S02_RUNS.md#10-acceptance-matrix--all-required-no-inherited-substitutions).
New evidence is narrower than the stage criteria. W2 denotes the deferred
worker/database campaign, not a test result or an instruction to restart it.

| ID | What was established or retained | Why it is still deferred / required evidence |
|---|---|---|
| A01 | [Closed routes, S01 retention, owner and finalizers](#s01-preservation-checks) across the local OFFLINE path matrix | Repeat on the final integrated candidate, including deferred paths. Historical and current source inventories are distinct. |
| A02 | [One queued Run across API and same-volume PostgreSQL restarts](#queued-run-restart-checks), with independent SQL and original HTTP bytes | Recheck on the integrated candidate. Terminal-state restart and worker outages are separate rows. |
| A03 | No new capture-barrier witness at M1-5; see [subsequent admission evidence](#registry-capture-checks) | Revalidate both sides of the capture boundary with the final integrated source. |
| A04 | Earlier acknowledgement loss and by-request reads; see [later replay checks](#request-replay-checks) | Recheck the combined receipt, source and storage cases on the final integrated candidate. |
| A05 | Supervised exclusive lock. In W1, three Runs reached success with at most two concurrent leases. | Single-Run contention, pre-claim SQL abort and uncertain claim recovery still need W2. |
| A06 | M1-2 fences late writes. W1 resumed the old owner after the successor had already succeeded. | Check rejection during an active replacement lease and distinguish a normal stale guard from a repository failure during cleanup. |
| A07 | M1-3 exercises 11 cancellation/publication cases | Claim, failure and deadline overlap across the full lock-order matrix still need W2. |
| A08 | API restart preserved recovered history and the new result. W1 injected an exception before the completion COMMIT. | The injected exception was neither a SQLSTATE nor an ambiguous acknowledgement. All terminal states across API, worker and database restarts remain open as a set. |
| A09 | W1 observed an owned database outage, recovery and reconnect exhaustion in separate cases. | Phase-specific SQL failures, retirement, reconnect and prior/fresh UI behavior still need integrated evidence. |
| A10 | Separate W1 checks cover a real 300-second queued deadline, interruption exhaustion, a row-lock deadline and nonquiescent exits. | Verify attempts and deadlines across abort/reconnect together with scheduling, shared disposal grace and actual exit. |
| A11 | [Concurrent final-place admission, reservations, size boundaries and late slot retirement](#capacity-and-retirement-checks) | Repeat on the integrated candidate. Synthetic size controls do not establish worker reachability. |
| A12 | [HTTP, ASGI and storage controls](#request-rejection-checks) cover malformed input, legacy denial and pre-admission effects | Revalidate on the final integrated candidate. The audit is scoped to the observed paths. |
| A13 | [Concurrent pages, storage readiness and outage reads](#read-consistency-and-recovery-checks) supplement the four GET families after reconciliation | Repeat on the integrated candidate. Worker outage and browser stale-state checks are separate. |
| A14 | [Paired supervised publications, SQL and HTTP readback](#manifest-reproducibility-checks) supplement the pure variants | Actual repeat claims on the same Run remain deferred under W2. Final producer parity is separate. |
| A15 | [PostgreSQL privileges, integrity, API disposal and supervised refusals](#storage-integrity-and-disposal-checks) | Worker secondary failures use a model. The real driver and reconnect matrix remains deferred under W2. |
| A16 | [Fresh OFFLINE HTTP, Node/Chromium replay, mutations, reload and transition checks](#client-wire-and-receipt-checks) | Repeat against the final integrated source. The frozen corpus is not regenerated; controlled callbacks are not real browser races. |
| A17 | [Controlled EN/KO Chromium recovery, storage faults, selection, deadlines, retries and cancellation](#browser-recovery-and-observation) | Repeat on the integrated candidate. The tab's routed replies and virtual time do not prove server effects or real elapsed deadlines. |
| A18 | [Browser submission, lost acknowledgement and replay with maximum unavailable source, queued cancellation, held receipt and supervised completion](#supervised-browser-pipeline) | Running cancellation, failure, held cleanup, SQL abort, outage and prior-data versus fresh unavailable paths still need integrated evidence. W2 remains deferred. |
| A19 | [EN/KO keyboard, focus, maximum S01 content, states and ordered events; separate real API library and lock checks](#keyboard-and-layout) | Repeat both checks on the integrated candidate. Controlled layout observations do not establish W2 effects or deployment readiness. |
| A20 | [Owned sentinel and failure cleanup, clean and incomplete ASGI shutdown, retained custody and closed admission](#local-release-checks) | Not a permanent-hang rescue or full I3/W2 acceptance. Integrated final-source review, canonical and exact-commit gates, and authorized active checks remain separate. |

## Historical checkpoint

Full S02 is **not accepted**, but the known error-classification, retry-focus,
scroll-oracle and dedicated-test-discovery corrections are committed:

- `672cc8c`: snapshot/request error normalization, distinct compiler result-limit
  failure and `make worker`, preserving DDoSpector startup compatibility.
- `5f54508`: focus-preserving read retry, bounded keyboard/clip verification,
  dedicated browser-test routing and pure offline-failure regression tests.
- `9d71adc`: 720 validated synthetic manifest variants covering legal categorical
  policy, profile/asset, resource-stop and evidence-subset combinations.

Scoped verification passed: API1215 (446.79 seconds within600), Web2025/55 files,
tooling31, pure/boundary98, Python/Web lint, typecheck and production UI build.
The real private-PG/API/separate-worker/browser normal path and independent
PG/HTTP snapshot/result comparison passed, including EN/KO at1440/1024/390px
and Agent/Campaign execution locks. The dedicated browser suite passed21 cases;
the default E2E collection retains89 cases (collection is not full execution).
After the test-routing-only correction, earlier API/PG evidence was reused with
explicit user approval and unchanged product bytes.

The later manifest-only slice passed720 new cases plus19 existing cases and
canonical Python Ruff; it did not rerun API/UI or DB suites. Expected manifest
bytes/digests use a standard-library test oracle. This verifies repeat pure
calls, not real worker retries, actual asset ingestion or fresh producer parity.
Both code/test slices received scoped independent source review. The existing
500kB bundle warning remains; no active product-service rollout was performed.

Remaining work is the blocked W2 worker/DB fault-and-recovery obligations,
expanded state/source/maximum-content combinations, final producer matrices,
complete canonical gates and active/exact stage acceptance. Incremental commits
do not close those obligations or authorize exhausted execution allowances.

The sections below retain the earlier verification snapshots and their original
limitations; they are not current execution permissions or final-source passes.
Their baseline is `7e2549e99f2c59f064f720920d4feec8d4e973d4`, with the frozen
acceptance matrix in `stages/S02_RUNS.md` (§10). The original contract and
historical receipts remain unchanged. Namespace compatibility is documented in
`NAMING.md`.

## Historical verification work

- Correct the stale API construction-route assertion using the exact frozen method/path inventory, preserving the native reentrancy checks.
- Correct the two existing Ruff-failing probe files without changing their function behavior or executing the blocked backend probes.
- Include `tests/tooling` in `make test` and `make lint`; `make test-tooling` runs it independently. Keep `tests/runs` mandatory in the complete `make test` target; no gate was dropped to obtain green.
- Verify both locales at 1440/1024/390px through the existing normal Runs browser path. Naming-only overview screenshots do not satisfy Runs acceptance.

The first tooling target used the console pytest entry point and failed collection because the root `tools` namespace was not on its import path. The target now uses `uv run --frozen python -m pytest tests/tooling -q`; the actual target passed 31 cases. Original missing-target/coverage failures and the collection error are retained, not relabeled as product passes.

## Historical adjudication

### Received API/Ruff candidate

The isolated candidate now passes all 13 construction tests and the Python Ruff
selection, including `tests/tooling`. Its three-file delta replaces the stale
route count with exact ordered method/path inventories and fixes only helper
formatting/imports. The independent read-only review accepted these changes and
the two canonical-tooling files. The three candidate changes are now integrated;
fresh combined checks remain separate from that source/evidence acceptance.

The single permitted full API run collected 1215 cases and completed 1097 with
passed setup/call/teardown before the 180-second outer deadline. One case was in
flight and 117 had not started. The quota/pagination case began at observer
elapsed time 174.415 seconds; this is not evidence that it hung for 180 seconds
or caused the whole-suite delay. The uv exit was 143 and the supervisor rejected
the run; pytest's individual exit was not observed. The original receipts and
owned-process retirement records are preserved. That result did not authorize a
retry. Later separately approved600-second runs passed; the old timeout is not
a current full-API failure.

### Received normal-path UI result

The one permitted real UI/API/PG/worker invocation failed the new EN/1440px
keyboard check: `Retry run read` issued the expected GET, received the exact
terminal response, and became enabled again, but was no longer focused. The
saved matcher repeatedly resolved the actual button. Disabling that button while
reading is a source-backed cause hypothesis, not an independently reproduced
root-cause fix. Independent review accepted the actual focus failure as
`UI-FOCUS-01`, rather than a selector-only or invented-contract failure.

The same review found `UI-ORACLE-02`: the new geometry observer can confuse
offscreen text inside a keyboard-scrollable container with inaccessible clipping.
That observer was not reached in the failed run; this is not a demonstrated
product clipping defect and does not justify changing product CSS. Both the
focus behavior and the observer required correction at that checkpoint. The
corrections and subsequent scoped passes are summarized above.

The A19 matrix is 0 passed / 1 failed / 5 not reached. Agent/Campaign lock checks
and the helper's final independent PostgreSQL byte comparison were not reached.
The separate frozen Chromium parity case passed all 5259 entries in that same
invocation; it does not replace the failed UI case or final-producer acceptance.
The test-only candidate is retained, not integrated. No runtime retry or product
correction has been admitted. Parent readback confirms the recorded processes and
exact owned PG container/volume are absent; this is cleanup evidence, not a
behavioral pass.

The accepted API/tooling corrections were checked together in an exact private
snapshot: construction13, tooling31, canonical `make lint` and `make build`
passed. The build's existing 500kB chunk warning remains. These receipts precede
this documentation-only adjudication update; application/test code is unchanged.
They do not replace the incomplete full API or failed UI gates. Further full API
and full UI admissions required an explicit bounded continuation decision at
that historical checkpoint. These paragraphs preserve the original failures,
not the current permission or acceptance state.

## Historical acceptance rows before M1-5

| ID | Status at that checkpoint | Remaining scope / evidence qualification |
|---|---|---|
| A01 | PARTIAL | API1215 and scoped legacy/S01 checks passed; whole-stage preservation/combined acceptance remains separate. |
| A02 | PARTIAL | Fresh normal browser/private-PG/worker and exact PG/HTTP readback passed; complete restart witness not accepted. |
| A03 | OPEN | Capture timing/source lifetime/late admission and final source-bound integration obligations remain. |
| A04 | PARTIAL | Confirmed POST HTTP-response loss and GET-only reload verified earlier; all404/COMMIT and8192-byte unavailable-source combinations remain. |
| A05 | BLOCKED_W2 | Actual concurrent worker claims and pre-claim SQL abort/ambiguous-claim obligations are within blocked backend work. |
| A06 | BLOCKED_W2 | The original terminal-only witness gap was resolved for the saved source version; current complete restart/fencing acceptance remains open. |
| A07 | PARTIAL_BLOCKED_W2 | Queued cancel verified; running/terminal/deadline arbitration matrix not accepted. |
| A08 | BLOCKED_W2 | Terminal restart immutability and complete atomic failure matrix not accepted. |
| A09 | BLOCKED_W2 | DB outage and SQLSTATE abort/disposal/reconnect obligations not accepted. |
| A10 | BLOCKED_W2 | Retry exhaustion/watchdog/real300s expiry/exact connection-disposal evidence not fully accepted. |
| A11 | PARTIAL | Prior admission/quota/custody evidence retained, no full latest-source integrated acceptance. |
| A12 | PARTIAL | Pre-DB/query79 and pure offline-failure19 passed; DB-backed and whole-stage obligations remain. |
| A13 | PARTIAL_BLOCKED_W2 | Pagination source evidence retained; outage/readback no-cache combinations still open. |
| A14 | PARTIAL_BLOCKED_W2 | IR-01 correction and720 pure categorical manifest cases committed; real worker repeat attempts/final producer acceptance remain open. |
| A15 | BLOCKED_W2 | Complete driver/cleanup/DDL/integrity outcome matrix not accepted. |
| A16 | PARTIAL_FINAL_PRODUCER_OPEN | 5259 frozen Node/Chromium entries checked, not a newly regenerated final-source producer corpus. |
| A17 | PARTIAL | Client corrections and unit matrices retained; every required real-browser storage/receipt/selection combination not closed. |
| A18 | PARTIAL_BLOCKED_W2 | Normal unmocked UI→HTTP→PG→worker path verified; combined faults/outage/recovery matrix not accepted. |
| A19 | PARTIAL_NORMAL_UI_PASS | Known focus/oracle defects corrected. Six locale/viewport rows, Agent/Campaign locks and final normal PG comparison passed; complete cross-state/maximum-content coverage is not claimed. |
| A20 | OPEN | Scoped reviews, component gates and normal PG/browser acceptance passed. Full canonical/final-producer/active stage gates remain; checkpoint commits are not stage completion. |

## Non-waived limits

The previously provider-blocked W2 workload is not retried, rephrased or reassigned by this continuation. Generic API-test/lint repairs and the bounded normal UI checks are separate work, not backend fault acceptance. No service restart, foreign-resource access, automatic source-data recovery or deployment is performed.

The original180-second API failure and its distinct route-count/JUnit issues are preserved. Later approved600-second runs retained the test selection, assertions and internal deadlines; no quota test was skipped or weakened. Their success does not retrospectively explain the original timeout.

No final S02 completion commit or S03 advancement is justified until every required row, independent acceptance and active/exact gates pass. Source-bound reports and original failures are retained under `.hermes/artifacts/campaign-01/S02/verification-resume/`, `post-commit-completion/` and `manifest-variants/`. The frozen acceptance contract is unchanged.
