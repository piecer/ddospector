# P0-B3 · Guardian crash supervision (local process scope)

## Scope and non-goals

This adds an explicitly selected supervisor process around the P0-B2 Guardian.
The caller must already own one stopped local target and the P0-B1 private state
root. No target is spawned, discovered, restarted, or adopted. The supervisor
spawns only the fixed installed `ddospector.lab.guardian` module, without a shell,
with an isolated Python interpreter and a minimal environment.

This is not SessionOwner/HTTP/device adapter integration, LIVE admission, a
same-UID sandbox, packet/device stop readback, or W2/full-S02 acceptance. Existing
callback-only authority and API/CLI execution refusals remain unchanged.

## Explicit process entry point

The six FD arguments have the same meaning as P0-B2:

    # Caller opens and passes only these reviewed, owned descriptors.
    python -m ddospector.lab.supervisor \
      --spec-fd SPEC_FD --target-pidfd TARGET_PIDFD \
      --control-fd CONTROL_READ_FD --release-fd RELEASE_READ_FD \
      --ready-fd READY_WRITE_FD --state-dir-fd PRIVATE_STATE_DIR_FD

The caller keeps the sole external control writer. Input specs and the state
namespace are trusted immutable inputs, not authenticated external approvals.
The target is single-process, already stopped before any action, and remains
subject to P0-B2's trusted local signal-authority assumption.

## Admission and lifetime

1. Validate the closed P0-B2 spec, private directory identity, baseline claim,
   distinct anonymous pipe directions, pidfd identity, and stopped target.
2. Exclusively create `supervisor-claim.json` with mode 0600 and fsync both the file
   and directory. Any existing leaf, including partial data or a symlink, refuses
   admission with `SUPERVISOR_ALREADY_USED`. Never read, delete, or repair it.
3. Spawn Guardian with private control/release/ready pipes and open its pidfd.
   Guardian inherits no external controller pipe ends. The supervisor retains the
   sole private control writer, so supervisor death produces Guardian control EOF.
4. Validate exact private `READY\n` plus EOF before publishing public `READY\n`.
   Only afterward may exact caller `GO\n` plus EOF be forwarded to Guardian.
   Public READY is nonblocking. Partial or extra release data fails closed.
5. Monitor caller control, target pidfd, Guardian pidfd, and the original absolute
   monotonic deadline. The deadline is never reset by readiness, process startup,
   failover, or restart. Guardian independently retains its deadline as well.
6. On controller loss/STOP/invalid control, deadline, Guardian exit, or supervisor
   runtime error, confirm target exit or perform pidfd TERM then KILL using the
   original grace. Do this before waiting for Guardian or writing final evidence.
7. Close private pipe ends and reap Guardian. Allow one second for normal exit,
   then kill the owned Guardian and allow one additional second for reaping.
   A forced Guardian stop or missing status is uncertain, never successful recovery.

In a poll batch target exit precedes Guardian exit, deadline, and control. A
natural target exit is observation, not an assertion that its action succeeded.
`release_forwarded` proves forwarding only, not that Guardian released or the
target performed an action; use the separate Guardian receipt for its observations.

## Crash, hang, and restart policy

- Guardian death: supervisor observes its pidfd and stops the target. A nonzero
  Guardian exit yields exit 75 even if the supervisor confirms target exit.
- Supervisor death: the surviving Guardian observes private control EOF and stops
  the target. There may be no supervisor final receipt; absence is not success.
- Guardian frozen: supervisor's absolute deadline still stops the target, then
  retires the frozen Guardian with a separate bounded wait.
- Supervisor frozen: Guardian's absolute deadline remains effective. This is a
  deadline bound, not an immediate hang-detection/heartbeat SLA.
- Restart: refuse the consumed state root before READY or child spawn. No automatic
  retry, target respawn, budget refund, lease renewal, or execution resumption.
  A fresh authorized session after reconciliation is a separate operation.

Two mutually watching processes do not solve simultaneous death/freeze, host
failure, hostile same-UID signalling, or kernel/filesystem stalls. Service-manager
installation, separate UID/cgroup/network boundaries, independent hardware stop,
and target-side action capability remain OPEN. No system service is installed.

## Records and outcome

In addition to the existing baseline and Guardian records, the supervisor creates
at most two fixed leaves, each at most 4096 bytes, with O_EXCL/O_NOFOLLOW, mode
0600 and file/directory fsync. Existing bytes are never overwritten.

`supervisor-claim.json` binds kind `GUARDIAN_SUPERVISOR_CLAIM`, schema 1, profile and
authority hashes, state dev/inode, target pid/start/boot, and original deadline.

`supervisor-receipt.json` binds kind `GUARDIAN_SUPERVISION_RECEIPT`, schema 1, those
hashes/identities, trigger, `ready_published`, `release_forwarded`, `target_stopped`,
signal list, `guardian_returncode`, `guardian_forced_stop`, and `cleanup_uncertain`.
No raw profile, path, payload, arbitrary exception, or credential is recorded.

- Exit 0: monitored process retirement and durable local receipt; not DUT PASS.
- Exit 78: invalid pre-admission input or an already-used root; no READY or signal.
- Exit 75: supervisor/Guardian failure, unconfirmed retirement, or record I/O error.
  A final receipt collision never prevents the preceding stop attempt.

A claim write failure can leave a consumed partial claim before any child spawn.
The stopped target still belongs to the caller. Generic filesystem latency is not
bounded. `target_stopped` is pidfd process-exit observation, not proof that packets
or external device output have ceased.

## Verification and remaining requested work

`tests/lab/test_supervisor.py` exercises real owned children, Guardian SIGKILL,
supervisor SIGKILL, each observer's SIGSTOP/deadline, control/release refusals,
identity binding, exclusive restart rejection, receipt retention, and natural
exit. No packet sender, network endpoint, or external device is used. The first
crash regression failed against P0-B2 because the target survived Guardian death;
the restart regression failed because an existing claim did not block READY.

Descriptor ownership and close-once are checked on real children too: the caller
keeps the sole external control writer, Guardian receives only the private pipe ends
it was handed, and every descriptor the supervisor retires is closed exactly once.
The one-shot public READY is produced by retiring that write end once; closing an
already retired descriptor was reproduced and corrected, because a reused number can
close an unrelated descriptor. A post-admission runtime failure keeps the consumed
claim, still attempts the original-grace stop, and is recorded as uncertainty with
exit 75 rather than success.

Canonical lab coverage is collected by `make test-phase3-config` and `make test`.
Full gate and source-bound corpus receipts are separate from focused tests; this
contract alone does not declare final acceptance.

### Closeout evidence on the merged final source (2026-11-28 KST)

- The three canonical Ruff findings on `tests/lab/test_supervisor.py` (I001, SIM105 x2)
  were resolved with minimal edits; the canonical Python range now reports all checks passed.
- `make test-phase3-config` on the merged final source: 1046 passed, exit 0. The 21 original
  supervisor cases are preserved and 3 contract tests were added (24 collected).
- One genuine normal-only capture against this merged source binds both supervisor modules
  in its source inventory; see `docs/NORMAL_WIRE_VERIFICATION.md`. That is the
  `NORMAL_WIRE_VERIFIED` level for this revision, and a lab process-contract PASS remains
  `LOCAL_PROCESS_VERIFIED` — P0-B3 product acceptance is **not** closed by this card.
- The six-FD/spec/record protocol, the immutable root, the original absolute monotonic
  deadline, the sole private control writer, close-once descriptor ownership and the
  stop-before-receipt ordering are unchanged by the closeout.

The user's remaining requirements retain their original acceptance criteria:

- SessionOwner plus actual adapter: separate adapter execution authority, approved
  baseline protocol, resource lifetime integration and failure readback.
- Same-UID isolation/capability barrier: chosen deployment security boundary and
  action capability enforced by the target, not an external SIGSTOP observation.
- Packet/device stop: identified sensor/device API and independent physical/output
  readback, not process-exit substitution.
- Aggregate PPS/BPS/packet/byte/connection budgets: site limits plus atomic durable
  accounting and actual transmission-boundary enforcement; HTTP payload bytes are
  not TCP wire-byte/packet measurements.
- DUT/LIVE: explicit site profile, isolation, DUT/SINK/NIC, passive readiness,
  separately bounded baseline/test-load approval, and operator stop path.
- W2/full-S02: all original acceptance rows, actual fault/recovery receipts and
  final source-bound UI/worker/PG gates; normal-path or supervisor tests do not
  satisfy these rows or erase historical execution/correction limits.