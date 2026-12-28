# Historical P0-A normal-wire provenance and verification

## Scope

This is the first follow-up to `PLAN_PROGRESS2.md`, based on product revision
`0530b0729403edd8985b3d1f4fa322d066356668`. In that slice, runtime `src/` was unchanged.
The change repairs a stale verification input, not a demonstrated DUT or Runs
runtime failure. The original progress report remains a historical audit.

The subsequent P0-B1 local-authority change has its own source and acceptance gates
in `P0B1_EXECUTION_AUTHORITY.md`. The P0-A accepted corpus is retained exactly as
`tests/fixtures/runs/normal-wire-p0a.json`; it is not a fallback for the latest
`normal-wire-current.json` source gate. The observations below belong to P0-A.

Implementation, actual normal capture and Node/Chromium replay are recorded below.
The independent R1/R2 correction review accepted the implementation and saved
capture bindings. Final scoped canonical results and integration are separate
closeout gates; this document does not infer them from a generated file alone.

## Current promoted receipt

The OFFLINE worker refresh (2026-12-28, `diag-tzKxlS2J/runs`) produced the
schema 3 projection `normal-wire-current.json` (259244 bytes, mode `0644`,
SHA-256 `b136f64e1bd843ed8b4a0e648e98b0c627fc83d2a14fc96c605c45e73b1a9220`).
All 122 producer paths were checked. The changed inputs relative to D7 are
`src/aiddos/runs/worker.py`, `src/aiddos/runs/worker_connection.py` and
`tools/s02_web_probe.py`. Reassembling the portable projection from the
private records reproduced the file exactly. The selected worker exited 0;
the other three invocations refused with exit 69. The probe exited 0, all
observed children retired and the owned, network-isolated PostgreSQL
container and volume were confirmed absent. Node and offline parser-page
Chromium replay matched on the ordered labels, digests and decisions for
12 recorded ASGI responses and 39 retained synthetic negatives. This does
not measure a device or exercise W2 recovery.

## D7 receipt (historical)

The 2026-12-27 D7 fixture is the exact schema 3 projection emitted under
`d7-refresh-7GPVhJ7I/runs` (259244 bytes, mode `0644`, SHA-256
`b3e9dcdbca39ce293eb3ad4ab4f1ce471cba92c6dc80dc8855a23a2e713e5ab8`).
Only `src/aiddos/runs/lifetime.py` changed among the 122 producer inputs.
Reassembly from the original probe, workers and PostgreSQL journal matched
the emitted bytes. The probe and selected worker exited 0, the three refused
worker invocations exited 69, and native retirement and owned PostgreSQL
cleanup were verified. Node and Chromium agreed on the ordered labels,
hashes and verdicts for 12 actual ASGI responses and 39 unchanged synthetic
negatives. This checks the parser, not D7 timing, W2 or device behavior.

## Projects receipt (historical, before D7)

The schema 3 fixture matches `normal-wire-20261225-projects` byte-for-byte
(259244 bytes, mode `0644`, SHA-256
`59f2bf386f4b621c63126f7d18ccd1d3287f182f677ec2019ef214143ad3c52a`).
Independent reassembly from the retained probe, worker and PostgreSQL records
matched the projection and all 122 source commitments. The API wiring, boundary,
errors, scenario lookup and new projects package changed. The probe exited 0,
native retirement was clean, and the pinned PostgreSQL container and volume
were confirmed absent. These 12 ASGI observations and 39 synthetic negatives
cover the Runs parser, not product acceptance or device behavior.

## P2-04 receipt (historical)

The schema 3 fixture is byte-identical to the portable projection from
`normal-wire-20261220-p2-04-fix1` (255920 bytes, mode `0644`, SHA-256
`e8414ef8173c2841e555c87865e8c6bcd6dcbe2ed2ce756a9e7163ef3a19db4e`).
Reassembly from the private capture matched all 115 source commitments. Only
`src/aiddos/evidence/rules.py` changed in the producer inventory since M1-3.
The probe exited 0; PostgreSQL was `CLEAN`, the pinned image matched and the
owned container, volume and native children were absent. The 12 ASGI responses
and 39 retained synthetic negatives test the Runs parser, not evidence quality
or equipment behavior. See the [separate helper correction](PHASE2_EVALUATION.md#p2-04-correction-capture-only-criteria).

The Python capture and provenance tests passed 78 cases; the Web fixture and
proof tests passed 110. In a separate parser-only replay, Node and Chromium
agreed on all 51 ordered labels, hashes and decisions with no denied requests.

## M1-3 receipt (historical)

The schema 3 fixture at that checkpoint was byte-identical to the portable projection from
`normal-wire-20261219-m1-3-final1` (255920 bytes, mode `0644`, SHA-256
`d52cbbe883066f5e1966fdc45505499c2b58fc4e8eb4e27c23a18061017e8bcf`).
Reassembly from the private raw records matched. All 115 source commitments
matched; only `worker.py` and `worker_connection.py` changed from the previous
receipt. The probe exited 0. PostgreSQL was `CLEAN`, the registered image
matched the pin, and no owned container, volume or native child remained.

The Python capture and provenance tests passed 78 cases; the Web fixture and
proof tests passed 110. The parser-only replay matched every ordered label,
SHA-256 and decision in Node and Chromium: 12 recorded ASGI responses accepted
and 39 historical synthetic inputs rejected, with no denied requests.

This is normal-path evidence only. The cancellation races and controlled
driver errors are separate tests described in [Phase 1](PHASE1_WORKER.md#m1-3-when-cancellation-races-completion).

## Guided workflow receipt (historical)

The retained `normal-wire-20261219-guided-final1` capture supersedes
`normal-wire-20261217-guided-final3`. The promoted schema 3 file is byte-identical
(255920 bytes, mode `0644`, SHA-256
`9ebea3beafb1157144c8f3f0d4b2ea6fde6c742fa2e6ddd688addad8e52cc217`).
Reassembly from the original records matched the projection. All 115 producer
commitments matched. The probe exited 0, PostgreSQL was `CLEAN`, the pinned
image identity matched and the owned container, volume and native children were absent.

The Python checks passed 78 tests and the Web proof suite passed 110. The first
browser replay failed because the React plugin injected `/@react-refresh`. The
unchanged test on a parser-only Vite server (no React plugin, HMR or API proxy)
matched all 51 Node/Chromium hashes and outcomes: 12 recorded accepts and 39
historical synthetic rejects, with zero denied browser requests.

## Corpora at the P0-A checkpoint

- Preserve `tests/fixtures/runs/normal-wire.json` byte-for-byte. Its SHA256 is
  `e3ee5b76d6a180d3a6d61462174c695989c444adc2f4bdb9c11a94d0aca47922`.
- The P0-A accepted corpus, now `tests/fixtures/runs/normal-wire-p0a.json`, has SHA256
  `04fa85bd80ea052efb35c1fea781fe8dac01095da36addbc95fc1bca947877d2`.
- The P0-A corpus contains 12 newly captured positive ASGI responses and all
  39 unchanged historical synthetic consumer-negative rows. It is not 51 real
  experiments, a network TCP capture, or a UI-to-worker browser workflow.
- Schema 2 retains the exact raw capture/report strings and hashes, completed
  probe/process report, four worker starts/exits, actual module origins, native
  process retirement, and PostgreSQL creation/cleanup journal.
  Its exact 93-path inventory covered all `src` Python/SQL files at that checkpoint,
  `pyproject.toml`, `uv.lock`, the input producer, probe and capture/ownership helpers.
- Ordinary consumers independently enumerate source paths, verify hashes and
  the linked completion/origin/cleanup graph, preserve all row identities and
  bytes, and reject incomplete or stale input. Both corpus files have pinned hashes.
  Adding, deleting or changing a covered source requires genuine new capture;
  tests neither regenerate fixtures nor fall back to historical success rows.
- Hashes and local receipts prove consistency and recorded provenance, not
  authentication against a malicious writer able to replace code and evidence.

## Actual normal-only capture

On 2026-11-10 (KST), the corrected P0-A capture invocation used the cached
PostgreSQL image through the existing ownership harness: network none, no published
ports, private Unix socket, separate roles/database and no ambient PG credentials.
The original normal probe actions, assertions and deadlines were preserved; its
only change binds imports to the checkout and opts into nonsecret origin receipts.

Observed run label: `normal-wire-observed-run` (instance UUID omitted).

The preceding capture-01 completed, but independent review found a supervisor
late-zero deadline bypass and incomplete promotion validation. Both were reproduced
before correction. Its source, raw bytes and review HOLD remain historical evidence.
The corrected source consumed one separate capture-02 allocation; cumulative P0-A
captures are 2, not a retry/reset of an older W2 or model allowance.

| Boundary | Observation |
| --- | --- |
| Probe | Natural exit 0; complete final report |
| Selected separate worker | Exit 0; SUCCEEDED, attempt 1 |
| Repeated completed Run | Exit 69; no repeated execution |
| Previous-attempt fixture | Exit 69; explicitly SQL-seeded requeued state, not a crash test |
| Unresolved lease | Exit 69; real claim without computation, not concurrent-worker acceptance |
| PostgreSQL readback | Stored result equals actual HTTP result |
| Native ownership | Probe and new-session worker descendants tracked by the existing subreaper/pidfd owner; no remaining identities |
| PG ownership | Existing immutable-ID/labels/mount/volume checks; container and volume removed and exact absence read back |
| Promotion | Checkpoint fixture emitted only after full report, source equality and native/PG cleanup checks |

The original OFFLINE result remains preparation-only: `NOT_EVALUATED`, null
measurements and null defense verdict. No application model, DUT or traffic engine
was called. The normal capture does not resume full S02/W2 or reset prior limits.

## Portable Node refresh

The fixture at that checkpoint was refreshed after removing the product harness dependency
on `/usr/bin/node`. A fresh private-PostgreSQL/separate-worker capture retained
12 recorded positive HTTP rows plus the unchanged 39 synthetic consumer-negative
rows. The selected stored Run report had `state=SUCCEEDED`; the individual corpus
rows do not carry Run state. Every owned native child was reaped and the
retirement receipt reported `clean=true`, no remaining resources and no errors.
The only changed source commitment in the normal-wire manifest is
`tools/s02_web_probe.py`; the promoted fixture SHA-256 is
`3b51502ae23d7a4df061f81a81c2c6fa7dc9fa81aeac9e16e708ff631443a631`.

A separate local smoke probe, retained outside the promoted normal-wire fixture
and not claimed as source-bound Phase-1 acceptance, resolved Node before
environment sanitization, launched Vite with that absolute executable, returned
HTTP 200 for the UI root, retained a direct API health receipt, and recorded
Vite's configured API proxy target. It stopped with `phase=STOPPED`,
`failure=null`, clean native retirement and a retained exited PostgreSQL
container. This is local harness portability evidence only; it does not add DUT
traffic, LIVE authority or W2 acceptance.

## Independent Guardian source refresh

P0-B2 added `src/aiddos/lab/guardian.py` and the public
`src/ddospector/lab/guardian.py` entry point. The checkpoint normal-wire fixture was
captured once more against the exact new source using a new private PostgreSQL
owner and separate one-shot workers. It retained 12 recorded positive HTTP rows
and the unchanged 39 synthetic consumer-negative rows; the stored Run report was
`SUCCEEDED`, native retirement was clean, and no process/resource remained.

Relative to the retained portable-Node v2 capture, the only source-inventory
changes are the two new Guardian modules. The normal-wire path does not invoke or
claim acceptance of the Guardian process; this refresh proves only that the
existing OFFLINE ASGI/PG/worker path remains source-bound and unchanged in scope.
The fixture promoted for that refresh was byte-identical to private capture label
`normal-wire-guardian-v4`
and has SHA-256
`27789f8065abd94b34c27ae7262cc997ff99950e767b1af353d698452a71e568`. It is a retained
historical receipt, superseded as the current pin by the 2026-12-05 refresh below.

## Reproduction

Explicit capture, from the repository root with the installed project environment:

```sh
.venv/bin/python tools/normal_wire.py --output /absolute/new-private-directory
```

The destination must be new and absolute. The helper refuses existing output,
does not pull images or use a caller database, does not overwrite repository
fixtures, and does not retry failed captures. Retain failed output and ownership
records; never adopt/delete unknown resources. An operator must review and promote
an actually completed artifact together with its new hash and parity evidence.

Effect-free proof checks and exact-byte Node replay:

```sh
.venv/bin/python -m pytest tests/tooling/test_normal_wire_capture.py tests/tooling/test_normal_wire_provenance.py -q
npm --prefix web test -- src/pages/runs/normal-wire.test.ts src/pages/runs/normal-wire-proof.test.ts
```

The dedicated browser case uses `web/playwright.runs-parity.config.ts`, explicit
`I3_WEB_ORIGIN`, `I3_WEB_OUTPUT`, and `FOCUS_CHROMIUM`. Its launcher must own a new
loopback strict-port Vite process with a dedicated proxy-free config, deny `/api/`,
use a short private TMPDIR and retire its browser/Vite subtree. The default Vite
config proxies `/api` and must not be used for this isolated replay. The ordinary
API/UI E2E launcher is not a replacement for this gate.

## Verified controls and preserved failure

- The original normal-wire test reproduced `Producer source changed` at collection,
  before test bodies. The old corpus and that failure remain preserved.
- Python provenance fault controls first reproduced two missing identity checks;
  after correction, the capture/assembly controls and existing NativeChildren
  controls passed (42 tests in the combined preflight).
- Web mutation controls first failed 19 cases covering incomplete/foreign proof,
  omitted/added sources and reordered rows. They then passed 23 cases alongside
  all 51 ordinary decoder cases (74 total). These are guard tests, not new PG runs.
- The first browser replay failed the network allowlist because borrowed
  `node_modules` resolved Vite's `env.mjs` outside the copied checkout. Its trace,
  failure and clean retirement are retained. No product/test assertion was relaxed.
- A byte-matched source copy with private dependency files corrected that setup.
  The unchanged browser case passed all 51 Node/Chromium hash/outcome comparisons,
  with zero denied requests, native retirement and exact listener absence/rebind.
  This is corrected-environment replay, not a retroactive pass of the first run.
- R1 now checks the original probe deadline after completion observation as well
  as during waiting; deterministic on-time/late-zero schedules preserve cleanup.
- R2 checks native launch argv against the selected Run and recorded worker starts,
  module names against their source paths, exact raw capture/report hashes and
  decoded agreement, and contradictory cleanup/errors/daemon-unavailable records.
  The reviewer reproductions are persistent Python/Web regressions with a valid
  current-corpus control before each mutation. Corrected focused checks passed
  58 Python cases (including retained ownership controls) and 80 Web cases.
- A relocated verification checkout exposed a test-only archival-path assumption.
  Archive replay now maps only the already-hashed current source inventory and
  immutable legacy bytes into the independently recorded capture root. It changes
  no proof bytes, cwd/argv checks, mutation or assertion, and never opens the old
  private checkout. The added unchanged-input/drift controls and all focused Python
  cases passed in the relocated environment (48 tests). Capture code and the actual
  corpus were not changed or recaptured for this test adaptation.
- The first full Web run in the copied environment had four setup failures: missing
  Git history and a symlinked virtualenv that violated the existing interpreter
  prefix assertion. A private Python 3.12 virtualenv reusing installed dependencies
  and read-only access to the real Git base corrected those bindings without
  changing tests. The unchanged full Web command then passed 3,151 tests. Initial
  failures and the intermediate interpreter-version preflight remain diagnostic
  setup history, not product regressions or erased failures.

## Evidence and open gates

Local task evidence is under
`.hermes/artifacts/progress2-p0a/attempt-7cbp1b8k/`:

- `baseline-normal-wire-red.log`, `capture-cli-red.log`, `provenance-red.log`,
  `consumer-proof-red.log`: preserved predecessor failures.
- `capture-01/`, `pre-correction/`, `independent-review.md`: predecessor capture,
  source and preserved review HOLD; not the corrected helper revision.
- `capture-02/`: corrected completed probe, raw captured bytes, source manifest, process
  receipts, ownership journal and parent exact-resource-absence readback.
- `consumer-green.log`: predecessor 74-case Node proof/decoder result.
- `corrected-current-python.log`, `corrected-current-web.log`: corrected 58/80-case checks.
- `browser-parity/`: failed borrowed-dependency replay, trace and retirement.
- `browser-parity-private/result.json`: corrected private-dependency replay.
- `browser-parity-corrected/result.json`: fresh corrected-corpus replay, all 51
  Node/Chromium comparisons, zero denied requests and verified native/listener retirement.
- `independent-review-correction.md` and final gate receipts: corrected-source
  adjudication and closeout evidence, separate from actual capture execution.
- `independent-portability-review.md`: narrowly scoped archival test adaptation.
- `final-gates/`: separate scoped canonical command logs and final `closeout.json`.
  The closeout record, not file existence or a partial log, records each actual
  exit, evidence source and integration/preservation result.

Final scoped canonical commands are `make test-api`, `make test-chat`,
`make test-tooling`, `make test-evidence`, `make test-phase3-config`, `make test-web`,
`make lint` and `make build`. Disposable cache/basetemp/report paths are owned by
the verifier. The broad `make test`/`test-runs` and full S02/W2 remain outside this
slice; they must not be reported as passed merely because the scoped gates pass.

The repository corpus carries its proof graph so ordinary tests do not depend on
private evidence paths. Local artifacts contain additional diagnostic detail and
are not a new runtime API.

A-FINAL, actual selected-model Target/Skill/Scenario acceptance, broad fault/recovery
and multiworker acceptance, live Safety Gate/Watchdog, actual DUT measurement,
and caller deployment remain open. This change must not enable LIVE, MCP execution
or automatic model calls. The next product implementation priority is P0-B's
execution-authority and independent safety contract, not an unapproved traffic test.

## Exact HTTPS development-origin refresh

The explicit development-access opt-in now accepts a canonical HTTPS Origin whose
browser authority omits the default 443 port. HTTP without a non-default port,
noncanonical explicit default ports, unrelated Hosts/Origins and default-disabled
remote access remain refused. TLS termination and network restriction belong to
the operator's reverse proxy; this option adds no authentication or LIVE authority.

Changing `src/aiddos/api/dev_access.py` required a genuine fresh normal-only capture.
Exactly one capture completed on 2026-12-05 against the final runtime bytes, using the
existing cached, network-isolated PostgreSQL owner and separate OFFLINE workers. The only
changed producer source commitment is `src/aiddos/api/dev_access.py`; all 96 current
source commitments were recomputed against the live worktree. The report returned probe
exit 0, PostgreSQL state `CLEAN`, container absence readback, clean native retirement and
no remaining native resources.

That completed capture uses private label `normal-wire-https-origin-v1`,
SHA-256 `ec7d506c71af4ba7499a07f6c97fd94e2b6a9a313a3c598ee5ac8d8b2e8c7d6f`. It is a historical
record and is no longer the current fixture pin; the then-current checkpoint was the 2026-12-05
refresh below, while the current pointer is maintained at the top of this document.
Its 12 recorded positive HTTP rows and 39 unchanged historical synthetic negative
rows retain distinct provenance. The Web pin changes together with the actual
capture; historical `normal-wire.json` and `normal-wire-p0a.json` remain unchanged.
The earlier Guardian-refresh hash above is a historical record, not the current fixture
pin.

This refresh is source-bound OFFLINE regression evidence, not an authenticated
remote deployment, selected-model evaluation, DUT traffic or full S02 acceptance.
Canonical and browser gate results must be read from their own actual receipts.

## 2026-12-05 admitted AI-probe refresh

The admitted outbound-probe path added `src/aiddos/api/ai_probe.py` and changed six
producer-pinned paths — `app.py`, `boundary.py`, `chat_models.py`, `chat_transport.py`,
`errors.py`, `models.py` — plus `pyproject.toml` (pytest marker registration). One genuine
normal-only capture ran on 2026-12-05 against the final live bytes, using the existing cached,
network-isolated PostgreSQL owner and separate OFFLINE workers: 51 cases (12 recorded positive
HTTP rows, 39 unchanged historical synthetic negatives), 97 source commitments, probe exit 0,
PostgreSQL state `CLEAN`, container absence readback, clean native retirement and no remaining
native resources.

The promoted `tests/fixtures/runs/normal-wire-current.json` is byte-identical to private capture
label `normal-wire-https-origin-v2`,
SHA-256 `b83405cb005e4c897ebb1f49dbe123104cac1dacc5b66ae0048de57a93034452`. The Web pin was taken
from that actual capture; no recorded hash was adjusted.

## 2026-12-06 refresh

The 2026-12-05 receipt stopped matching the tree afterwards. Two later changes to pinned producer
paths required fresh captures rather than hash edits: the lint fix in `src/aiddos/api/ai_probe.py`,
and the independent-review corrections in the probe path (exact named flag only, cap enforced during
transfer, request-path authority read in `boundary.py` and `chat_models.py`).

The receipt current at that historical checkpoint was captured after those corrections plus
the mode canonicalization: 51 cases (12 recorded positive HTTP rows, 39 unchanged
historical synthetic negatives), 97 source commitments, probe exit 0, report kind
`REAL_PRIVATE_PG_ASGI_HTTP_SEPARATE_ONESHOT_WORKER` state `SUCCEEDED`, PostgreSQL state `CLEAN`,
container absence readback, volume absence readback and clean native retirement.
Historical private capture label: `normal-wire-https-origin-v11`,
SHA-256 `e0520860555bf3d6d6044548851879d139cb1e876d17706645a4f8fb5494be81`, promoted
byte-identically to `tests/fixtures/runs/normal-wire-current.json`. Pinned source files are recorded
at mode 644; three files had been left 755 by tooling, which a clean checkout cannot reproduce.

Superseded records (kept, not edited): the 2026-12-05 capture
`b83405cb005e4c897ebb1f49dbe123104cac1dacc5b66ae0048de57a93034452`, the intermediate 2026-12-06
captures `f1e8b523449d20b2b31b1223f8a0ccd82911d4c307374b53a8ea56d884d7d092`,
`1deb5a13122294b5850cab1e80f57fef8cf3ac963f58444756ba358b748355af` and
`4e7ef7140fb52558820657e21e70ea40e7157c04be79ca1d1b2a9f88259a8b41`; `27789f80…` remains historical.
