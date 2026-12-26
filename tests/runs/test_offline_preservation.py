"""A01: every public Run operation must leave the adjacent S01 store intact."""

import pytest
from offline_fixtures import application_probe

pytestmark = pytest.mark.requires_docker


@pytest.mark.parametrize("state", ["clean", "quarantine", "ready"])
def test_offline_preserves_scenario_owner_and_legacy_routes(owned_pg, state, record_property):
    case = "preserve-" + state
    record_property("preservation_directory", str(owned_pg.directory / ("application-" + case)))
    result = application_probe(owned_pg, case)
    assert result["unowned_denied"] and result["case"] == case
    proof = result["preservation"]
    assert proof["phase"] == {"clean": "CLEAN", "quarantine": "PREPARED", "ready": "READY"}[state]
    assert proof["blocked"] is (state == "quarantine")
    assert proof["ticket_present"] is (state == "ready")
    assert proof["revision"] == 2 and proof["versions"] == [1, 2]
    assert proof["quota"] == [2, 0, 0, 131072]
    assert proof["states"] == ["CANCELLED", "SUCCEEDED"]
    assert proof["shutdown"] == "INCOMPLETE" and proof["released"]
    initial = proof["interruptions"][-1]["drain"]
    assert proof["final_drain"] == initial
    assert initial == {
        "schema_version": 1,
        "kind": "s02_api_drain",
        "outcome": "INCOMPLETE",
        "retained_operations": 1,
        "source_pending": 1,
        "db_pending": 0,
        "disposal_unconfirmed": 0,
    }
    assert proof["close_attempts"] == 1
    assert proof["checks"] == [
        "initial",
        "malformed",
        "live",
        "missing",
        "bad-digest",
        "create",
        "list",
        "by-request",
        "detail",
        "events",
        "replay",
        "conflict",
        "cancel",
        "cancel-again",
        "terminal-replay",
        "uncertain",
        "recover",
        "explicit-retry",
        "worker",
        "completed",
        "close-error",
        "cancel-task",
        "disconnect",
        "expiry",
        "shutdown",
        "after-shutdown",
    ]
    # The integration receipt must distinguish new captures from idempotent and
    # read-only operations. The source thread opens exactly one registry per capture.
    captures = {
        "missing",
        "bad-digest",
        "create",
        "uncertain",
        "close-error",
        "cancel-task",
        "disconnect",
        "expiry",
        "shutdown",
    }
    requests = [name for name in proof["checks"] if name not in {"initial", "worker"}]
    expected = [[name, int(name in captures)] for name in requests]
    assert proof.get("source_access") == expected, "incorrect per-request S01 access evidence"
    assert all(type(count) is int for _, count in proof["source_access"])
    assert [item["trigger"] for item in proof["interruptions"]] == [
        "cancel",
        "disconnect",
        "expiry",
        "shutdown",
    ]
    for item in proof["interruptions"]:
        assert item["revoked_before_release"] and not item["commit_issued"]
        assert item["retained_while_reading"] and item["retired_after_release"]
        assert not item["late_statements"] and len(item["source_threads"]) == 5
        assert len(set(item["source_threads"].values())) == 1
