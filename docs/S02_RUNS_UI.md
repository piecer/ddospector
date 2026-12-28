# S02 Runs UI — OFFLINE verification and remaining scope

## A04: recovering a lost submission

Reloading `/runs` with a pending receipt reads the saved identity. A 404
means the Run was not visible at that read, **not** that the first request
failed. Never start a replacement Run to resolve it. Use **Retry saved request
read** first. If a retry is necessary, **Retry identical saved request** uses
the original request ID and body. A successful POST still needs a verified
GET before the recovery slot clears.

The submission panel keeps the initial POST error separate from later lookup
errors while the document still owns that request. This is a local hint, not an
extra receipt field. Reload restores the saved identity, not that error. For a
full queue, wait for work to finish. For a source mismatch, check the original
version and digest. A 404 is not permission to discard or replace a key.

The capacity indicator uses the larger of the last verified list's `total`
(its `through` boundary) and the highest ordinal confirmed by the current
session's receipt reads. It never counts visible rows. This is a retained-record limit,
not physical disk usage or an estimate of unfinished jobs. Refresh the history
for a new snapshot. With 16 or fewer slots left, plan a backup and a separate
workspace. At 128, new submissions are disabled; existing reads and identical
request recovery remain available. No automatic pruning or workspace switch.

### Reading status safely

A Run in `QUEUED` with a prior attempt cannot be claimed by the selected
first-attempt worker. Do not register a replacement to resolve it. A separate
worker, not opening or refreshing a page, performs OFFLINE preparation.

Details and events are separate reads. A newer verified event sequence pauses
cancellation and hides the mismatched timeline. The same selection's bounded
poll reads the detail again without extending the original budget. A failed
read requires explicit retry. An older page is never shown as current; use
**Reload events**. Neither an event page nor a list row supplies a result.

The [dedicated Chromium case](../web/e2e/runs-replay.case.ts) uses a real
local build, loopback API and a new private PostgreSQL fixture for each row
and source condition. The S01 API saves an 8192-byte ScenarioVersion; its
timestamp width is fixed for sizing. After capture the harness moves the
fixture registry aside (EN) or replaces it with corrupt test data (KO).
The browser keeps a canonical receipt of at most 2048 bytes, not that record.

| Case | What reaches the client on reload | Recovery |
|---|---|---|
| `read-first` | Actual 404 while the first submission is held after capture and before the write transaction | The original commits. Only a click retries the saved request. POST 200, then GET by Run ID. |
| `commit-first` | The original has committed. The harness also drops the successful by-request GET so the receipt stays pending. | Explicit identical POST 200, then GET by Run ID. |
| `direct` | A successful by-request GET reaches the client after commit. | The slot clears without a second POST. |

The harness forwards the original browser body over HTTP once, keeps the
server's 202 for comparison and aborts delivery to the page. In `read-first`
the browser loses its connection to the test intermediary while the API hop
continues. This differs from [cancelling the API request](S02_VERIFICATION_STATUS.md#registry-capture-checks).
No API reply is synthesized. Playwright records the original receipt, replay
checkpoint when applicable and actual response bytes. The launcher compares
the API response order with the browser trace and checks the stored request,
snapshot, one queued job, initial event and one reservation independently.
`make test-e2e-web` does not run this case. The aggregate `make test-e2e`
runs it in pipeline mode after the ordinary suite. The standalone A04 invocation
without `--pipeline` starts no worker. Neither mode enables LIVE execution.

### Reproduce the replay check

Use an isolated Linux checkout with locked dependencies, the matching full
Chromium in the user's Playwright cache, a short private temporary directory,
the cached harness image and free loopback port 5175. Use a **new** private
output directory outside the repository. Keep the traces and local identities
private. Do not start the browser case against an existing service.

    # From the checkout root, serially; build the exact UI being tested.
    make doctor && make build
    TMPDIR=/absolute/short/private/dir .venv/bin/python -B tests/runs/verify_replay_ui.py --output /absolute/private/evidence/new-replay

## A18: supervised browser check

Use the [same prerequisites](#reproduce-the-replay-check) and a separate
output directory. Do not run this alongside another database test or launcher.

    # Opt in to a separately supervised first attempt. Never use an existing API.
    make doctor && make build
    TMPDIR=/absolute/short/private/dir .venv/bin/python -B tests/runs/verify_replay_ui.py --pipeline --output /absolute/private/evidence/new-pipeline

The launcher continues each A04 case **in the recovered tab** and adds these
[browser actions](../web/e2e/runs-pipeline.case.ts) with both source conditions:

| Case | Browser action | Expected outcome |
|---|---|---|
| `normal` | Submit, confirm by GET and open the submitted Run. | The selected detail learns `SUCCEEDED` through polling. |
| `cancel` | Withhold delivery of the first detail. Select the matching history row, wait for a verified read to clear the receipt, observe a poll, then explicitly cancel. | `CANCELLED` before claim, no worker and no result. |
| `held` | Submit B, then A. Delay A's acknowledgement while starting a direct-ID read. After acknowledgement, drop the confirmation and hold its retry. Observe and cancel B, release the retry, then deliver the older read. | Only B is cancelled. A's checkpointed receipt stays byte-identical until its own retry resolves. The older response cannot reopen A, move focus from B or change storage. Explicitly open A to observe completion. |

The history list is a separate read. A row can still say `QUEUED` when the
selected detail advances. On reload and in a new tab, check the fresh list
before selecting the retained ID. No new submission or original-intent claim
is needed. See the [SQL and browser checks](S02_VERIFICATION_STATUS.md#supervised-browser-pipeline)
for the evidence files, consumer-only controls and remaining scope.

## A19: using the keyboard

Use Tab and Shift+Tab to move between the controls. Focus the retained Runs
table and use the horizontal arrow keys to see the remaining columns on a
narrow screen. Activate an ID with Enter. **Close details** stops observation,
not the Run. It returns focus to the row, submission link, lookup button or ID
field that opened the detail. If that control is gone, focus returns to the
exact-ID field. If a pending button disappears **after** closing, the same
fallback applies only while focus is still there. Moving to another control
or selecting another Run takes precedence. An invalid lookup does not replace
the open detail's invoker. A focused Cancel button stays in place during a
poll, but neither Enter nor Space can send a cancellation until it is eligible.

Expand **Captured scenario and declared limits** to inspect the frozen values.
The **Complete verified record (JSON)** disclosure is separate. Tab into the
record and use Ctrl+Home and Ctrl+End to reach its first and last lines. A
successful preparation has no measured defense verdict. A cancellation request
is not a completed cancellation. If the detail becomes stale, use the explicit
read retry; changing the language does not cancel anything.

For the keyboard matrix and the separate S01 acknowledgement and locked-action
checks, see [Keyboard and layout](S02_VERIFICATION_STATUS.md#keyboard-and-layout).

## M1-5: read-only history after operator recovery

The browser opens the shipped `/runs` route **after** the M1-4 worker and
operator commands finish. It does not submit a job, cancel it, or repair a
lease. In this closed test environment the LIVE start control remains locked.
Other installations can show a separately authorized LIVE panel; navigating
to history does not execute it. OFFLINE success still means preparation only.

A new private PostgreSQL fixture is used for each branch. The existing M1-4
probe interrupts a worker before publication, waits for lease expiry, reconciles
one inspected ID, leaves a queued sibling untouched and completes a third Run.
The API is restarted on the same database; PostgreSQL is not restarted.

| First Run before recovery | Expected history in the browser |
|---|---|
| `RUNNING` | `QUEUED`, attempt 1, generation 2; fifth event `REQUEUED` with `LEASE_EXPIRED`. This is not a new first claim. |
| `CANCEL_REQUESTED` | `CANCELLED`, attempt 1, generation 2; sixth event `CANCELLED` with `LEASE_REVOKED`. No result and no further cancellation. |
| In both branches | The untouched sibling is `QUEUED` at attempt/generation 0/0. The new Run has one `SUCCEEDED` publication, a manifest and null measurements and verdict. |

### Reproduce the dedicated check

Use a clean isolated checkout, the frozen project environment, installed Web
packages and matching full Chromium under the user's Playwright cache. Run
`make doctor` first. Use Linux with the owned Docker harness and its cached
pinned image. Choose a short private temporary directory and a **new** absolute
output directory outside the checkout. No other test job should share it.

```sh
# From the isolated checkout; both parent directories must be yours.
# First check redirect containment using only disposable loopback listeners.
(cd web && TMPDIR=/absolute/short/private/dir node e2e/handoff-redirect.mjs)
TMPDIR=/absolute/short/private/dir .venv/bin/python -B tests/runs/verify_handoff_ui.py \
  --output /absolute/private/evidence/new-handoff-run
```

Only the launcher creates the disposable database, API and Vite listeners and
starts `web/playwright.runs-handoff.config.ts`. Do not supply an existing
service or run the case directly against a developer server. The API inherited
socket and strict-port Web listener must belong to this invocation before
HTTP. The Vite proxy has no default backend. Browser requests are same-origin
GETs only. The verifier converts 3xx responses to a marked failure before the
browser can follow them. The separate redirect control expects **two** such
refusals (page and API) and **zero** requests at the owned destination. Both
ports are checked for release after the browser exercise, even on failure.
Local Vite socket attempts are counted and closed without connecting;
other sockets and foreign or non-GET requests fail the check. Keep the output
private: it includes HTTP bodies, local process and database identifiers,
Playwright traces, screenshots and the source manifest.

Each branch runs EN and KO at 1440×900, 1024×900 and 390×664. Each case checks
one list, three details and three event pages requested by the UI. The test
then explicitly requests three by-request controls. These are **not** UI
recovery lookups. The test observes a clone of the first completed `fetch`
response per URL, without modifying the response passed to the app or issuing
a replacement GET. This avoids losing consumed response bodies in Chromium's
debugging protocol. The two decoders receive identical bytes. The
comparison covers status, request context, byte length, SHA-256 and decoded
content, with independent HTTP/SQL checks and unchanged DB snapshots across
observation. The ten samples per case are not a count of every network request
or of independent Runs. The test uses keyboard activation and close after
programmatic focus, samples text visibility in scrolled viewports and checks
focus return. This is not a complete keyboard or assistive-technology audit.

See [the M1-5 disposition](S02_VERIFICATION_STATUS.md#m1-5-evidence-and-deferrals)
for the historical corpus, negative controls and remaining acceptance work.
The ordinary Playwright suite does not discover this opt-in case. No existing
producer fixture, acceptance rule or execution permission was replaced.

## Historical I3 portability checkpoint (full integration on hold)

The F1/F2/F3 client corrections and E1 Node evidence received scoped acceptance
after independent source review and successful Web tests/lint/typecheck/build.
The manual-review checkpoint deferred backend and real-browser integration.
The subsequently authorized I3-only continuation makes the existing browser
harness portable and exercises its first full-mode normal UI path. This does
not close backend acceptance or the complete S02 browser matrix. See
`S02_REVIEW_CHECKPOINT.md` and the source-bound `browser-evidence/report.md`.

This is the production `/runs` route, not a demo. `operations/RunsPage.tsx`
exports the new Runs workspace. Existing components, scenario validators,
styles and dependencies remain the foundation. No backend, dependency or
shared configuration change belongs to this delta.

## Operator behavior at the I3 checkpoint

- Select a saved historical scenario/version and `offline_manifest_v1`.
  Start requires a verified source and healthy independent Runs read.
- LIVE was disabled for this checkpoint. OFFLINE preparation creates no traffic, device connection,
  evidence ingestion or defense verdict. A successful manifest is explicitly
  `NOT_EVALUATED`; measurements and verdict remain null.
- Run history is bounded keyset pagination. Detail and ordered events expose
  captured IDs/digests, source revision, timestamps, attempts and generations.
  Full verified JSON and captured scenario details remain inspectable.
- A single app-lifetime pending request survives route navigation. Only
  `aiddos.s02.pending.v1` is used, with a canonical 2048-byte receipt.
  Initial POST acknowledgement cannot clear it; one exact-identity GET follows.
  Reload is GET-only. Explicit identical-key replay is separate from storage
  recheck. Storage failures never permit replacement of an unresolved identity.
- Ordinary history observation does not manufacture original submission intent.
  It retains one full Detail, immutable identity and terminal checkpoint.
  Unrelated pending A cannot be adopted/cleared by viewed B. Cancel requires
  verified non-stale nonterminal Detail; failure requires a fresh explicit GET.
- Polls have one outstanding request, at least one second between completions
  and subsequent polls, and a 300-second view budget. Each HTTP operation has
  its own 10-second deadline. Navigation does not cancel server work.
- Errors mean unavailable/stale, never empty success. Source failures and run
  store failures are separate. Failed/SNAPSHOT_INVALID summaries remain usable
  without weakening Detail integrity validation.

## Strict boundaries

`raw.ts`, `object.ts`, `wire.ts`, `pages.ts`, `grammar.ts` and `client.ts` enforce
raw UTF-8/token ceilings, recursively closed shapes, UUID/time/numeric bounds,
finite reachable state/counter transitions and deterministic Snapshot/Result
integrity. Direct objects reject getters, hidden/symbol properties, prototypes
and sparse arrays before copying. Byte accounting rejects cumulative excess
before canonical-copy allocation. `receipt.ts`, `storage.ts`, `checkpoint.ts`,
`observer.ts` and `controller.ts` keep recovery intent separate from observation.

## Verification material and invocation

Frozen H1 input `tests/fixtures/runs/h1/selected-index.json` has 1096 entries including
legacy, repeated and seeded responses: it is NOT 1096 independent acceptance
cases or a worker proof. New tests hash-check original files. The differential
manifest under `tests/fixtures/runs/parity/` preserves real source/provenance and labels
mutation negatives. These exact-byte fixtures are now committed with the source,
so ordinary Web tests do not require the private campaign directories. Historical
Node/Chromium evidence remains separately scoped. The I3 continuation runs the
same 5,259 manifest entries through Node and Chromium and retains fresh browser
HTTP receipts separately; it does not regenerate or relabel the frozen H1 corpus
as final-source producer parity.

Canonical Web commands are `npm test`, `npm run lint`, `npm run typecheck` and
`npm run build`, always invoked with the assigned absolute prefix and distinct
owned npm user/global config plus owned cache. `next-evidence/native/` records
argv, literal environment, source snapshots, actual exit, timeout latch,
descendant ownership and reaped/closed/absent receipts for each invocation.

`tools/s02_web_probe.py CONFIG [full|scoped]` is an owned-resource verifier:
- CONFIG supplies this repository root, assigned runtime and literal environment.
- default `full` selects actual browser-create/recovery/cancel/worker plus parity.
- explicit `scoped` selects actual ephemeral-Origin denial, unrelated ordinary
  B observation, native-API-created B processed by a separate worker, and parity.
  It is NOT replacement acceptance for the full browser-create scenario.
- Full mode requires an explicit integer `authorized_web_port` of 5175 or 5182
  before PG construction. Use only the port authorized for this invocation;
  collision refuses without adopting or contacting the existing listener.
  Scoped denial mode instead requires an unallowed ephemeral origin.
- The API inherits an already-bound private loopback socket. The UI reservation
  is released only for its own strict-port Vite start; the child's announcement,
  PID/start identity and actual listener inode must agree before HTTP readiness.
  The immutable Vite proxy receives exactly the owned API origin via
  `VITE_API_PROXY_TARGET`. Active 5173/5180 are always forbidden.
- `web/playwright.runs.config.ts` is repository-relative, requires explicit
  `I3_WEB_ORIGIN`/`I3_WEB_OUTPUT`, and has no `webServer` or default endpoint.
  `--list` collects the two full-mode cases without starting a server/browser/DB.
  Test 30s, expect 10s, caller 90s, retries zero remain unchanged.
- Native children have boot/start and pidfd custody, bounded descendant retirement
  and reaped/closed/absent receipts. Piped raw logs retain writes through a reopened
  stderr descriptor without overwriting earlier startup evidence. Browser network
  journals/traces survive assertion failures; foreign page requests are denied.
- PG uses only the protected I0 harness, exact cached image, fresh anonymous
  volume and private Unix socket. Children retire before PG disposal. Final
  independent PG readback compares this run's captured input/result with HTTP.

## Open acceptance and preserved incidents

**Historical Browser POST admission HOLD (superseded only for this I3 slice):** the protected development boundary accepts
only Origin ports 5173/5175/5180/5182, not a randomly assigned test UI port.
The real full browser-create test failed honestly with ORIGIN_NOT_ALLOWED.
No boundary patch or Origin spoof was used. The new I3 work order authorizes an
actually owned 5175 listener (5182 only as an explicitly adjudicated free fallback).
The first new full-mode browser run passed create → queued cancel → second create
with dropped HTTP response → GET-only reload → separate-worker SUCCEEDED, with
independent PG Snapshot/Result comparison, EN/KO, keyboard and mobile checks.
Dropping the confirmed POST's HTTP response is not an uncertain database COMMIT
fault. Final source/gate status and original failures remain in `browser-evidence/`;
two browser tests are not full A16–A19 or full-stage acceptance.

An earlier verifier typo used `AEGIS_API_PROXY_TARGET` instead of the existing
`VITE_API_PROXY_TARGET`; that browser attempt made forbidden GET-only contact
with default 5180 and failed before its first POST. It is retained as a verifier
scope violation, not a clean execution or zero-foreign-access proof. See
`next-evidence/active-port-read-incident.json`. Subsequent invocations use the
correct explicit proxy and recorded environment.

Final W2 corrected-source producer parity, combined corruption/lost-ACK/large-
source/outage cases, complete A16–A19 adjudication, full integrated I3 review and
parent full/exact/active gates remain open. W2's interruption must not be worked
around by this role. The scoped browser/worker proof does not close these gates.
See `next-evidence/report.json`, case matrix, original failures and final receipts.
Historical `next-evidence/` paths above refer to retained local campaign evidence,
not files shipped as a runnable browser harness. This checkpoint is committed for
manual review only; no naming change, active deployment or full S02 acceptance is claimed.
