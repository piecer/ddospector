"""Cumulative LIVE accounting over the admitted session root; no repair, no self-approval.

One claim per owned root is the single-LIVE limit. Charges are append-only create-only
records: a consumed claim or a fenced write is never re-read, rewritten or reconciled.
The approved total comes from the operator gate document only, and the sum covers every
chargeable stage together (baseline, test load, monitor, recovery).
"""

from aiddos.lab import live_gate, session

CLAIM_LEAF = "live-claim.json"
MAX_CHARGE = 64

_CODES = frozenset({
    "LIVE_NOT_CLAIMED", "LIVE_ALREADY_ACTIVE", "PERMIT_CONFLICT", "PERMIT_RETIRED",
    "BUDGET_EXHAUSTED", "BUDGET_FENCED", "INVALID_STAGE", "INVALID_CHARGE",
    "GATE_BINDING_MISMATCH", "RECORD_IO_ERROR",
})


class BudgetError(Exception):
    """Closed, sanitized accounting refusal."""

    def __init__(self, code: str):
        self.code = code if type(code) is str and code in _CODES else "BUDGET_EXHAUSTED"
        super().__init__(self.code)

    def __str__(self):
        return self.code


def _leaf(stage: str, prefix: str) -> str:
    return f"{prefix}-{stage}.json"


class LiveBudget:
    """Chargeable stages only; sensor preparation and reporting are decision stages."""

    def __init__(self, owner: session.SessionOwner, accepted: dict):
        self._owner = owner
        self._accepted = dict(accepted)
        self._spent = 0
        self._active: dict | None = None
        self._fenced = False
        self._closed = False
        self._spends: dict = {}

    def claim(self):
        if self._accepted.get("status") != "LIVE_GATE_ACCEPTED":
            raise BudgetError("LIVE_NOT_CLAIMED")
        if self._owner.profile_sha256 != self._accepted["profile_sha256"]:
            raise BudgetError("GATE_BINDING_MISMATCH")
        if self._owner.leaf_exists(CLAIM_LEAF):
            raise BudgetError("LIVE_ALREADY_ACTIVE")
        self._record(CLAIM_LEAF, "LIVE_RUN_CLAIM",
                     gate_sha256=self._accepted["gate_sha256"],
                     decision_ref=self._accepted["decision_ref"],
                     site=self._accepted["site"],
                     approved_total_requests=self._accepted["approved_total_requests"],
                     stage_order=self._accepted["stage_order"])
        return self

    def acquire(self, stage: str) -> dict:
        """One live permit at a time; a retired permit is never reused."""
        if self._closed:
            raise BudgetError("LIVE_NOT_CLAIMED")
        if self._fenced:
            raise BudgetError("BUDGET_FENCED")
        if stage not in live_gate.STAGE_ORDER:
            raise BudgetError("INVALID_STAGE")
        if self._active is not None:
            raise BudgetError("PERMIT_CONFLICT")
        cost = min(MAX_CHARGE, self._accepted["approved_total_requests"] - self._spent)
        if cost <= 0:
            raise BudgetError("BUDGET_EXHAUSTED")
        permit = dict(schema_version=1, stage=stage, reserved=cost,
                      spent_before=self._spent, spent_after=self._spent + cost,
                      permit_leaf=_leaf(stage, "live-permit"))
        self._record(_leaf(stage, "live-permit"), "LIVE_STAGE_PERMIT", stage=stage,
                     reserved=cost, spent_before=self._spent, spent_after=self._spent + cost)
        self._active = permit
        return dict(permit)

    def charge(self, stage: str, actual: int) -> dict:
        """Record the actual spend; an over-reservation is a refusal, not a silent clamp."""
        if self._active is None or self._active["stage"] != stage:
            raise BudgetError("PERMIT_CONFLICT")
        if type(actual) is not int or actual < 0 or actual > self._active["reserved"]:
            raise BudgetError("INVALID_CHARGE")
        permit = self._active
        if self._spent + actual > self._accepted["approved_total_requests"]:
            raise BudgetError("BUDGET_EXHAUSTED")
        self._record(_leaf(stage, "live-spend"), "LIVE_STAGE_SPEND", stage=stage,
                     reserved=permit["reserved"], actual=actual,
                     spent_before=self._spent, spent_after=self._spent + actual)
        self._spent += actual
        self._spends[stage] = actual
        self._active = None
        return dict(schema_version=1, stage=stage, actual=actual, spent=self._spent,
                    approved_total_requests=self._accepted["approved_total_requests"],
                    remaining=self._accepted["approved_total_requests"] - self._spent)

    def release(self, stage: str) -> dict:
        """Retire a permit without spending it; the permit leaf stays as the record."""
        if self._active is None or self._active["stage"] != stage:
            raise BudgetError("PERMIT_CONFLICT")
        self._record(_leaf(stage, "live-release"), "LIVE_STAGE_RELEASE", stage=stage,
                     reserved=self._active["reserved"], actual=0,
                     spent_before=self._spent, spent_after=self._spent)
        self._spends[stage] = 0
        self._active = None
        return dict(schema_version=1, stage=stage, actual=0, spent=self._spent)

    def settle(self) -> dict:
        if self._active is not None:
            raise BudgetError("PERMIT_CONFLICT")
        self._closed = True
        total = self._accepted["approved_total_requests"]
        return dict(
            schema_version=1, kind="LIVE_BUDGET_SETTLEMENT",
            gate_sha256=self._accepted["gate_sha256"],
            approved_total_requests=total, spent=self._spent, remaining=total - self._spent,
            spends=dict(self._spends), fenced=self._fenced,
        )

    def spent(self) -> int:
        return self._spent

    def _record(self, leaf: str, kind: str, **fields) -> None:
        try:
            self._owner.record(leaf, kind, **fields)
        except session.SessionError as failure:
            if failure.cleanup_uncertain:
                self._fenced = True
            raise BudgetError(failure.code) from None
