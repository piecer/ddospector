# Historical checkpoint records

Contents here are preserved records, not current status. Current state is in `STATUS.md`.

- [2026-12-16 operator-gated effect acceptance](2026-12-16-OPERATOR_GATED_EFFECT_ACCEPTANCE.md)

## S02 manual-review checkpoint (record, moved from README)

The immediate delivery goal has changed to a **human-supervised, single-worker,
single-scenario OFFLINE run in a project-owned local environment**. Automatic
recovery and multiworker operation are deferred, not accepted. The current scope
and implementation checklist are in `docs/PHASE1_SUPERVISED_OFFLINE.md`; the
checkpoint description below is historical and does not certify this new goal.

This checkout includes the OFFLINE Runs UI and its candidate API/worker implementation
for manual review. It is **not a completed S02 release**. At the user's request,
backend and real-browser integration acceptance are deferred for this checkpoint.
See `docs/S02_REVIEW_CHECKPOINT.md` for the verified scope, known gaps and review steps.
No LIVE traffic, device control or defense evaluation is enabled.
