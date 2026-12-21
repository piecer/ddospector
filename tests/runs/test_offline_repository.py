"""Real owned PostgreSQL application admission tests."""

import pytest
from offline_fixtures import application_probe

pytestmark = pytest.mark.requires_docker


def test_offline_missing_schema_never_migrates(owned_pg):
    result = application_probe(owned_pg, "missing-schema")
    assert result["response"]["body"]["code"] == "RUN_DB_NOT_READY"


def test_offline_real_migration_repeat_and_runtime_privileges(owned_pg):
    result = application_probe(owned_pg, "migration")
    assert result["quota"] == [0, 0, 0, 0]


def test_offline_incompatible_migration_preserves_foreign_shape(owned_pg):
    assert application_probe(owned_pg, "migration-incompatible")["foreign_shape_preserved"]


def test_offline_four_retained_delayed_acquisitions(owned_pg):
    result = application_probe(owned_pg, "lifetime-acquire")
    assert result["drain"]["outcome"] == "CLEAN"


def test_offline_missing_driver_is_not_ready(owned_pg):
    assert (
        application_probe(owned_pg, "driver-missing")["response"]["body"]["code"]
        == "RUN_DB_NOT_READY"
    )


def test_offline_http_create_captures_real_s01_atomically(owned_pg):
    result = application_probe(owned_pg, "create")
    assert result["quota"] == [1, 1, 0, 65536]


def test_offline_idempotency_and_reads_never_reopen_source(owned_pg):
    result = application_probe(owned_pg, "idempotency")
    assert result["quota"] == [1, 1, 0, 65536]


@pytest.mark.parametrize("source", ["missing", "corrupt"])
@pytest.mark.parametrize("order", ["read-first", "commit-first"])
def test_recovery_across_commit_with_unavailable_source(owned_pg, order, source, record_property):
    case = f"recovery-{order}-{source}"
    record_property("evidence_directory", str(owned_pg.directory / ("application-" + case)))
    proof = application_probe(owned_pg, case)["recovery"]
    assert proof["first_lookup"] == (404 if order == "read-first" else 200)
    assert proof["source_bytes"] == 8192
    assert proof["early_replay"] == (
        {"missing": "RUN_SOURCE_NOT_FOUND", "corrupt": "SCENARIO_STATE_CORRUPT"}[source]
        if order == "read-first"
        else None
    )
    assert proof["replay"] == 200 and proof["conflict"] == 409
    assert proof["quota"] == [1, 1, 0, 65536]


def test_offline_real_lock_abort_is_bounded_and_atomic(owned_pg):
    result = application_probe(owned_pg, "lock")
    assert result["quota"] == [1, 1, 0, 65536]


def test_offline_terminal_fixture_replay_is_truthful(owned_pg):
    result = application_probe(owned_pg, "terminal-fixture")
    assert result["fixture_kind"] == "DB_ONLY_NOT_WORKER_REACHABLE"


def test_offline_disconnect_revokes_before_late_acquisition(owned_pg):
    result = application_probe(owned_pg, "disconnect")
    assert result["revoked_before_rescue"]


@pytest.mark.parametrize("trigger", ["cancel", "disconnect", "expiry"])
def test_revoked_registry_read_cannot_admit(owned_pg, trigger, record_property):
    case = "capture-" + trigger
    record_property("evidence_directory", str(owned_pg.directory / ("application-" + case)))
    result = application_probe(owned_pg, case)
    proof = result["capture"]
    assert proof["trigger"] == trigger
    assert proof["status"] == (None if trigger == "cancel" else 503)
    assert proof["revoked_before_release"] and not proof["commit_issued"]
    assert proof["retained_while_reading"] and proof["retired_after_release"]
    assert proof["late_statements"] == 0
    assert proof["unchanged"] and proof["jobs_before"] == proof["jobs_after"] == 1
    assert proof["by_request"] == 404 and proof["lookup_code"] == "RUN_NOT_FOUND"


@pytest.mark.parametrize("condition", ["missing", "corrupt", "quarantined"])
def test_capture_precedes_append_and_survives_source_change(owned_pg, condition, record_property):
    case = "append-" + condition
    record_property("evidence_directory", str(owned_pg.directory / ("application-" + case)))
    result = application_probe(owned_pg, case)
    proof = result["append"]
    assert proof["condition"] == condition and proof["appended"]["version"] == 2
    assert proof["queued"]["snapshot"] == result["response"]["body"]["snapshot"]
    assert proof["final"]["snapshot"] == proof["queued"]["snapshot"]
    assert proof["final"]["run"]["state"] == "SUCCEEDED"
    assert proof["final"]["run"]["attempt"] == 1
    assert proof["final"]["result"]["measurements"] is None
    assert proof["final"]["result"]["evaluation"] == "NOT_EVALUATED"
    assert proof["final"]["result"]["defense_verdict"] is None


@pytest.mark.parametrize(
    "case",
    [
        "atomic",
        "uncertain",
        "quota",
        "retention",
        "corrupt",
        "snapshot",
        "source-timeout",
        "source-shutdown",
        "same-key-race",
        "close-delay",
        "close-unconfirmed",
        "close-after-error",
        "ddl-bounds",
        "corrupt-input",
        "source-lock",
    ],
)
def test_offline_storage_boundaries(owned_pg, case, record_property):
    if case in {"same-key-race", "quota", "retention", "uncertain"}:
        record_property("evidence_directory", str(owned_pg.directory / ("application-" + case)))
    result = application_probe(owned_pg, case)
    assert result["case"] == case


def test_offline_actual_http_process_and_same_volume_restart(owned_pg):
    first = application_probe(owned_pg, "durability-create")
    assert first["detail"]["run"]["state"] == "QUEUED"
    owned_pg.revalidate()
    owned_pg.call("stop", "--timeout", "2", owned_pg.cid, timeout=5)
    assert application_probe(owned_pg, "durability-outage")["readback"]
    owned_pg.restart()
    assert application_probe(owned_pg, "durability-read")["readback"]
