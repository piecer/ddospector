# Supervised OFFLINE worker

This is the Phase-1 worker component, not full S02 acceptance or a persistent
local-environment launcher. Use only a project-owned local PostgreSQL instance
and the matching API/UI workspace. Never point the command at an unrelated socket.
See `PHASE1_SUPERVISED_OFFLINE.md` for the complete first-milestone checklist.

## One explicit execution

After the matching API has created a new OFFLINE Run, copy its complete lowercase
UUIDv4 ID and run from the repository root:

```sh
DDOSPECTOR_RUN_DB_SOCKET=/absolute/owned/socket make worker RUN_ID=<exact-run-id>
```

`make worker-once` is the same entrypoint. The shell forwards the value as one
argument; missing, uppercased or otherwise malformed IDs are rejected, not fixed.
The low-level equivalent is:

```sh
DDOSPECTOR_RUN_DB_SOCKET=/absolute/owned/socket \
  .venv/bin/python -m ddospector.runs.worker --run-id <exact-run-id>
```

The CLI now requires exactly one explicit mode. Missing, abbreviated, repeated
or conflicting selectors fail before database access (exit 2). This intentionally
breaks no-argument queue launches, including the legacy module name. Audit old
supervisor definitions before deployment; do not enable them automatically.
The developer-only `--automatic` selector is for the existing OFFLINE manifest
queue, not Phase 1 or authorization for unattended deployment. It does not start
traffic, spawn a service, or affect `make worker` or `make worker-once`.

The selected run must be QUEUED, have no prior attempt and remain within its
original deadline. Other queued runs are untouched. Any unresolved leased job
prevents a new supervised claim, including an expired lease: this worker does not
reclaim it. An exclusive lock on the local socket-directory inode prevents other
current-version workers from overlapping this supervised invocation. The lock
uses an owned descriptor, not a new/removable lock file, and is held through
computation and connection cleanup. The directory must not be replaced while the
workspace is in use; this is a single-machine cooperating-entrypoint guarantee,
not distributed exclusion or protection against an unrelated database writer.

## Error contracts by mode

The [D1, D2 and D4 decisions](S02_CONTRACT_ALIGNMENT.md#worker-entry-decisions)
keep the supported selected worker separate from the unaccepted daemon.
Diagnose the transaction **before** deciding who can act next. An error label
alone never authorizes another write. These criteria do not reopen W2.

| Evidence | Selected worker after startup | Original S02 automatic requirement, not an operator procedure |
|---|---|---|
| Failure before a mutating COMMIT | Preserve the primary cause. Abandon this invocation; no reconnect. | No inference of a committed claim. Only transient causes qualify for bounded recovery after actual retirement. |
| Definitive abort, including `55P03`, `40P01`, `40001`, `57014` | Keep the specific abort diagnosis even at COMMIT. Exit 75; do not publish a task failure. | Retire work and connection first. No continuation with the old token. |
| Mutating COMMIT issued, no definitive outcome | `COMMIT_UNCERTAIN`, exit 75. Read the stored identity and history; failed readback stays unresolved. | After safe retirement and bounded reconnect, read the exact affected Run before recovery or another claim. Neither absence nor a nonterminal read restores the old token. |
| Confirmed commit, later cleanup error | Keep the stored result authoritative. An unsafe exit is not rollback. | Never repeat a close of uncertain disposition. Pending work or an unconfirmed handle prevents reconnect. |
| Healthy guarded no-match (`STALE_CLAIM`) | Abandon the claim and exit 75, not a retry. | No writes. Discard the token and stop work within 1s or exit 75. Reuse only a healthy settled connection. A repository error here requires common abandon. |

The candidate implements the following decisions. The no-socket coordinator
checks are not independent real-database fault acceptance.

- **D1:** Both modes classify uncertain mutating COMMITs consistently, including
  `40003` and `08007`. Confirmed aborts retain their specific classification.
  Only the automatic mode may reconnect after verified disposal. Its first
  scheduled operation reads the affected Run. Failure preserves that target;
  a missing target ID stops the worker. No read grants the abandoned token.
- **D2:** A normal stale claim discards ownership. Reuse requires a settled,
  open driver. Rollback errors are handled as repository errors under the
  original shared grace, not another independent one-second window.
- **D4:** `REQUEUED` does not reset the attempt. A previously attempted Run is
  not eligible for selected execution. Another eligible Run must be explicitly
  selected; never create a replacement to resolve uncertainty.

The [selected coordinator model](../tests/runs/test_supervised_worker.py) checks
the diagnostic and the number of connections and claims together. The
[supervised PostgreSQL cases](../tests/runs/test_phase1_postgres.py) address
stored state separately. Neither is full automatic-worker acceptance.

## Outcomes

| Exit | Meaning |
|---|---|
| 0 | Selected run completed its OFFLINE preparation publication and worker cleanup |
| 1 | Selected run reached a non-success outcome during processing; inspect the stored run |
| 2 | Invalid command-line arguments; no worker execution |
| 69 | No eligible first claim, or an unresolved lease blocks admission; no automatic retry |
| 75 | Execution/repository/cleanup could not complete safely; outcome may require inspection |
| 78 | Configuration, schema readiness or local worker-lock admission refused |
| 130 | Supervised invocation interrupted; this does not mark its stored run successful |

The startup `ready` line is not a completion receipt. Inspect the actual Run,
events and manifest in the UI/API. Success is preparation only: there are no sent
packets, measured telemetry or defense verdicts.

If a worker stops without a confirmed terminal result, preserve the existing Run
and investigate before any new invocation. A RUNNING/CANCEL_REQUESTED record may
remain unresolved and block entry. Repeating the worker command does not repair it.
Do not delete the database, edit counters or launch the legacy daemon to force
progress.

Use the explicit operator path instead. Inspection is read-only and reports the
current state, generation and the action that is eligible under the same precedence
as worker recovery:

```sh
DDOSPECTOR_RUN_DB_SOCKET=/absolute/owned/socket \
  make runs-inspect RUN_ID=<exact-run-id>
```

If `eligible_action` is non-null, copy the returned state and generation unchanged
into the compare-and-set command:

```sh
DDOSPECTOR_RUN_DB_SOCKET=/absolute/owned/socket \
  make runs-reconcile RUN_ID=<exact-run-id> \
  EXPECTED_STATE=<returned-state> EXPECTED_GENERATION=<returned-generation>
```

The command takes the exclusive repository-directory lock, mutates only that Run,
uses the existing transactional transition and event path, and never deletes data.
A live lease returns `NOT_ELIGIBLE`; a changed state or generation returns `CONFLICT`;
both exit 69 without mutation. `BUSY` exits 75 when a worker owns the repository,
and configuration/schema refusal exits 78. These codes belong to the Python CLI;
GNU Make may report its own failure status. Read the JSON status and re-inspect
instead of changing the expected values by guesswork.

### M1-4: submitting a new Run after recovery

A worker can still refuse a first claim after another Run's lease has expired.
Do not submit another job to test readiness. In the same authorized repository,
inspect the interrupted ID again. For a first attempt before its deadline:

| Inspected state | Eligible action | What must be recorded after reconciliation |
|---|---|---|
| `RUNNING` | `REQUEUED` | `QUEUED` with reason `LEASE_EXPIRED`. It still occupies an unfinished slot and is not eligible for supervised replay. |
| `CANCEL_REQUESTED` | `CANCELLED` | Terminal `CANCELLED` with reason `LEASE_REVOKED`. There is no preparation result. |

Stop if the action is absent or unexpected, or the attempt, state, generation
or times differ from the prior observation. Review a deadline or retry-limit
outcome separately. For the matching case, use the exact values as shown above.
Check the `RECONCILED` receipt against the last event for that ID (sequence,
time, action, state, reason and new generation). Verify the same history by
looking up the original request ID. A missing response is not permission to retry.

Only then, if a separate preparation is wanted and capacity permits, submit a
new request with a new request ID. Confirm its new Run ID and zero attempts,
then select that ID once. Check its result and the old history separately.
This journal records the transition, not an authenticated operator identity.

## Scoped verification

```sh
make setup
make test-phase1
make lint
make build
```

`test-phase1` collects the coordinator/CLI/locking tests, the private PostgreSQL
normal and supervised recovery cases, pure compiler tests and tooling tests.
`test_operator_handoff_to_fresh_run` uses separate CLI workers and a real
loopback API. It stops the first worker before publication as in M1-2, checks
that a queued sibling cannot run even after expiry, and exercises the two M1-4
branches. After reconciliation it submits a third Run, completes only that Run,
then starts a new API process on the same private DB. It compares the three
histories, results and accounting with read-only SQL snapshots. It does not
restart PostgreSQL, use a retained operator workspace or test browser behavior.
Docker and the already-cached PostgreSQL image required by the owned test
harness must be available. It does not execute the deferred W2 outage,
restart, failover or retry-exhaustion campaign. The original full targets remain.

The normal database proof uses real in-process ASGI HTTP responses and separate worker/operator
processes, not a network API or browser. It checks selected-run completion, untouched
queued work, repeat refusal, raw stored-result/HTTP agreement, a real claimed lease
that is inspected before and after expiry, exact compare-and-set requeue, stale
compare-and-set refusal, a disclosed SQL-seeded prior-attempt refusal, and refusal
while another real unexecuted claim exists. The prior-attempt row is an admission
fixture; the operator recovery path uses the real PostgreSQL transition and event
transaction.

The preceding normal-wire corpus was captured from the normal ASGI/PG/worker path;
its 39 synthetic consumer negatives are retained unchanged. Producer-source and
response-byte checks remain enforced. This candidate changes two source inputs
shared with the Chat proof, plus the Runs browser launcher. Until both captures
are independently refreshed and checked,
those fixtures are historical only and the full release gate is blocked.
Historical TCP/browser capture evidence is
preserved in Git and campaign artifacts, not relabeled as fresh Phase-1 browser
verification. The owned network API/UI operator workflow is a separate milestone.

### M1-2: supervised lease recovery

`test_supervised_recovery_fences_late_completion` exercises a different path in a
fresh, isolated database. A separate supervised worker commits the two preparation
steps. The test injects a cooperative stop immediately before publication, not a
process crash or a database failure. At that checkpoint the probe starts a
competing worker and independently checks that operator inspection returns
`BUSY` while the first holds the directory lock. Both workers are direct children
of the probe in its process group. A timeout test checks cleanup using two
blocked child processes without a database. After interruption the probe waits for
the actual lease to expire; it does not rewrite job rows or seed the clock.

The test inspects the Run and reconciles it only with its exact observed state
and generation. It checks that the transition happens once, leaves the sibling
untouched and releases the leased slot. **REQUEUED does not make this previously
attempted Run eligible for the supervised worker.** It remains unfinished. A
separate, never-attempted Run can now finish exactly once when explicitly selected.

The probe reconstructs the old claim in memory and submits a heartbeat and a
validated completion through the production transitions, both after expiration
and after the sibling succeeds. It checks refusal against unchanged PostgreSQL
rows, events, quota and results. While the lease is valid it also varies the
attempt, generation and owner token one at a time. These are controlled stale
writes, not an old OS process returning after exit. Restart tests remain separate;
this proof does not authorize automatic recovery or close full S02/W2.

### M1-3: when cancellation races completion

Read the exact Run before doing anything else after a `RUN_COMMIT_UNCERTAIN`
response or a worker `COMMIT_UNCERTAIN` diagnostic (exit 75). Neither proves
rollback. The supervised `--run-id` worker preserves uncertainty when a mutating
commit loses its connection or session, or the driver reports unknown transaction
or statement completion. Known transaction aborts retain their own diagnosis.
For the selected worker this diagnostic never permits another invocation.
The separate automatic candidate is described under error contracts above.

| Observation | What to check |
|---|---|
| Cancel returns 202 | `CANCEL_REQUESTED` is durable intent, not a terminal state. Read the Run again. A valid owner can acknowledge it with `WORKER_ACK`. |
| Cancel returns 200 | Read the actual terminal state. If completion won, the response can still be `SUCCEEDED`; cancellation cannot overwrite the result. |
| Cancel returns 503 or worker exits 75 | Compare the Run detail, the lookup by original request ID and the events. If reads fail, the outcome remains unresolved. Do not resubmit a mutation to find out. |
| An abandoned cancel is still pending | Use the inspection procedure above. Only after the lease expires and `CANCELLED` becomes eligible can an operator reconcile the exact inspected state and generation (`LEASE_REVOKED`). |

The supervised race probe holds one transaction at the commit boundary and
requires PostgreSQL to report the other backend waiting on that holder. It
compares retained input, events, quota and result bytes with in-process ASGI
reads. The worker runs in a separate process. Negative controls inject an
error before commit admission, a driver disconnect without sending COMMIT, or
an error after a real commit. Only tests repeat cancellation after readback to
check idempotence. These are controlled driver faults, not a real network
partition, automatic failover, or full W2 acceptance.

## G2: supervised OFFLINE state retention

The MVP question is whether a Run disappears or publishes twice across the
supported interruption, restart and cancellation paths. The expected outcome
is **preservation**, not necessarily completion. An operator must still resolve
an abandoned lease. Neither a process exit nor a row marked `QUEUED` alone
establishes the result.

| Evidence in `tests/runs/test_phase1_postgres.py` | What to verify |
|---|---|
| `test_supervised_recovery_fences_late_completion` | A cooperative stop before publication leaves the input and progress intact. A stale writer cannot update the recovered Run, and the sibling can publish only once. |
| `test_supervised_cancel_publication_race` | PostgreSQL witnesses contention in both lock orders. Read by both IDs before replay. A terminal Run has one terminal event, a result only on success and no leased slot. |
| `test_operator_handoff_to_fresh_run` | The explicit transition releases the old owner. Only the fresh ID completes. A new API process reads the same histories, including the untouched sibling. |

`make test-phase1` exercises those cases. The [dedicated browser check](S02_RUNS_UI.md#m1-5-read-only-history-after-operator-recovery)
observes the HTTP view after handoff. Neither command restarts PostgreSQL for
these handoff cases. The separate G2 durability check recorded in [STATUS](../STATUS.md)
used a new owned fixture per case. After all clients and workers exited, it
compared ordered read-only snapshots of `inputs`, `jobs`, `events`, `results`
and `quota` before and after one harness restart. It required a new PostgreSQL
server start time, the same registered container and volume, and identical rows
including the stored bytes. This does not test losing the DB during a commit.

### M1-6: when to revisit concurrency

Keep one supervised worker per socket directory. The operator selects one
first attempt; a competing start must be refused rather than increase capacity.
The storage format's lease limit is not permission to run more workers.
Revisit the optional throughput test if concurrent execution becomes a
requirement, or measured waiting time or backlog misses an agreed target.
First specify ownership and recovery rules for that mode. This decision is not
a throughput measurement or acceptance of the historical daemon, automatic
recovery, HA or the [remaining S02 obligations](S02_VERIFICATION_STATUS.md#what-carries-forward).
