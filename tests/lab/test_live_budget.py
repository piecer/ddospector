"""Cumulative LIVE accounting: one claim per root, append-only spend, no repair."""

import json

import pytest
from authority_support import arguments, document
from live_support import SITE, gate, service_profile

from aiddos.lab import live_budget, live_gate, session


def admitted(tmp_path, raw, confirmation):
    inputs = arguments(document(raw, str(tmp_path)))
    return session.SessionOwner.admit(raw, confirmation, str(tmp_path), **inputs)


def refuse(code, call):
    with pytest.raises(live_budget.BudgetError) as caught:
        call()
    assert caught.value.code == code
    assert caught.value.__cause__ is None
    return caught.value


def open_budget(tmp_path, total=3):
    raw, confirmation = service_profile(8080, max_attempts=2)
    gate_raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=total)
    accepted = live_gate.evaluate(gate_raw, confirmed_gate_sha256=digest,
                                  profile_sha256=confirmation, site_binding=dict(SITE),
                                  target_ipv4="127.0.0.1")
    owner = admitted(tmp_path, raw, confirmation)
    return owner, live_budget.LiveBudget(owner, accepted).claim()


def test_claim_records_the_gate_and_is_exclusive(tmp_path):
    before = sorted(p.name for p in tmp_path.iterdir())
    owner, budget = open_budget(tmp_path)
    try:
        leaves = sorted(p.name for p in tmp_path.iterdir())
        assert "live-claim.json" in leaves
        claim = json.loads((tmp_path / "live-claim.json").read_bytes())
        assert claim["kind"] == "LIVE_RUN_CLAIM"
        assert claim["approved_total_requests"] == 3
        assert claim["stage_order"] == list(live_gate.STAGE_ORDER)
        assert (tmp_path / "live-claim.json").stat().st_mode & 0o777 == 0o600
        refuse("LIVE_ALREADY_ACTIVE", lambda: live_budget.LiveBudget(owner, {
            "status": "LIVE_GATE_ACCEPTED", "gate_sha256": claim["gate_sha256"],
            "decision_ref": claim["decision_ref"], "site": claim["site"],
            "profile_sha256": owner.profile_sha256,
            "approved_total_requests": claim["approved_total_requests"],
            "stage_order": claim["stage_order"],
        }).claim())
        assert sorted(p.name for p in tmp_path.iterdir()) == leaves
    finally:
        owner.close()
    assert before == []


def test_one_live_permit_at_a_time(tmp_path):
    owner, budget = open_budget(tmp_path)
    try:
        permit = budget.acquire("BASELINE")
        assert permit["stage"] == "BASELINE" and permit["reserved"] == 3
        refuse("PERMIT_CONFLICT", lambda: budget.acquire("MONITOR"))
        refuse("PERMIT_CONFLICT", lambda: budget.charge("MONITOR", 1))
        charge = budget.charge("BASELINE", 1)
        assert charge["spent"] == 1 and charge["remaining"] == 2
        # A retired permit is never reused; the recorded spend stays.
        assert json.loads((tmp_path / "live-permit-BASELINE.json").read_bytes())["reserved"] == 3
        refuse("PERMIT_CONFLICT", lambda: budget.charge("BASELINE", 1))
        assert budget.spent() == 1
    finally:
        owner.close()


def test_cumulative_total_covers_every_stage_together(tmp_path):
    owner, budget = open_budget(tmp_path, total=3)
    try:
        budget.acquire("BASELINE")
        budget.charge("BASELINE", 2)
        budget.acquire("MONITOR")
        budget.charge("MONITOR", 1)
        assert budget.spent() == 3
        refuse("BUDGET_EXHAUSTED", lambda: budget.acquire("RECOVERY"))
        settle = budget.settle()
        assert settle["spent"] == 3 and settle["remaining"] == 0
        assert settle["spends"] == {"BASELINE": 2, "MONITOR": 1}
        assert settle["fenced"] is False
        refuse("LIVE_NOT_CLAIMED", lambda: budget.acquire("BASELINE"))
    finally:
        owner.close()
    spend = json.loads((tmp_path / "live-spend-BASELINE.json").read_bytes())
    assert spend["actual"] == 2 and spend["spent_after"] == 2


def test_over_reservation_is_a_refusal_not_a_clamp(tmp_path):
    owner, budget = open_budget(tmp_path, total=4)
    try:
        budget.acquire("BASELINE")
        budget.charge("BASELINE", 3)
        permit = budget.acquire("TEST_LOAD")
        assert permit["reserved"] == 1
        refused_files = sorted(p.name for p in tmp_path.iterdir())
        refuse("INVALID_CHARGE", lambda: budget.charge("TEST_LOAD", 2))
        assert sorted(p.name for p in tmp_path.iterdir()) == refused_files
        assert budget.spent() == 3
        assert budget.charge("TEST_LOAD", 1)["remaining"] == 0
    finally:
        owner.close()


def test_release_retires_a_permit_without_spending(tmp_path):
    owner, budget = open_budget(tmp_path, total=2)
    try:
        budget.acquire("BASELINE")
        released = budget.release("BASELINE")
        assert released["actual"] == 0 and budget.spent() == 0
        assert json.loads((tmp_path / "live-release-BASELINE.json").read_bytes())["actual"] == 0
        settle = budget.settle()
        assert settle["spends"] == {"BASELINE": 0} and settle["remaining"] == 2
    finally:
        owner.close()


def test_binding_and_stage_refusals_write_nothing(tmp_path):
    raw, confirmation = service_profile(8080)
    gate_raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=2)
    accepted = live_gate.evaluate(gate_raw, confirmed_gate_sha256=digest,
                                  profile_sha256=confirmation, site_binding=dict(SITE),
                                  target_ipv4="127.0.0.1")
    owner = admitted(tmp_path, raw, confirmation)
    try:
        wrong = dict(accepted, profile_sha256="c" * 64)
        refuse("GATE_BINDING_MISMATCH", lambda: live_budget.LiveBudget(owner, wrong).claim())
        assert sorted(p.name for p in tmp_path.iterdir()) == ["baseline-claim.json"]
        budget = live_budget.LiveBudget(owner, accepted)
        budget.claim()
        snapshot = sorted(p.name for p in tmp_path.iterdir())
        refuse("INVALID_STAGE", lambda: budget.acquire("SENSOR_PREP"))
        assert sorted(p.name for p in tmp_path.iterdir()) == snapshot
    finally:
        owner.close()
