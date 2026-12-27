"""Real owned PostgreSQL application admission tests."""

import hashlib
import json
from pathlib import Path

import pytest
from offline_fixtures import application_probe

pytestmark = pytest.mark.requires_docker
ROOT = Path(__file__).resolve().parents[2]


def _admission_probe(owner, case, module, record_property):
    directory = owner.directory / ("application-" + case)
    record_property("evidence_directory", str(directory))
    result = application_probe(owner, case)
    raw = (directory / "handoff.json").read_bytes()
    handoff = json.loads(raw)
    assert handoff["case"] == result["case"] == case
    assert handoff["root"] == str(ROOT) and handoff["output"] == str(directory)
    # Derive the required files independently of the launcher and its case dispatch.
    required = {
        "Makefile",
        "pyproject.toml",
        "uv.lock",
        "src/aiddos/runs/migrations/001_offline_runs.sql",
        "tests/api/scenario_producer.py",
        "tests/runs/conftest.py",
        "tests/runs/lease_recovery_probe.py",
        "tests/runs/offline_fixtures.py",
        "tests/runs/offline_probe.py",
        "tests/runs/phase1_probe.py",
        "tests/runs/test_offline_repository.py",
        "tools/s02_harness.py",
        f"tests/runs/{module}.py",
    }
    required.update(str(p.relative_to(ROOT)) for p in (ROOT / "src").rglob("*.py"))
    assert set(handoff["source"]) == required, case
    for name in sorted(required):
        digest = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
        assert handoff["source"][name] == digest, name
    assert result["probe_source"] == f"tests/runs/{module}.py"
    assert result["handoff_sha256"] == hashlib.sha256(raw).hexdigest()
    record_property("handoff_sha256", result["handoff_sha256"])
    return result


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
    result = _admission_probe(owned_pg, case, "offline_replay_probe", record_property)
    proof = result["recovery"]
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
    result = _admission_probe(owned_pg, case, "offline_capture_probe", record_property)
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
    result = _admission_probe(owned_pg, case, "offline_snapshot_probe", record_property)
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


def test_offline_actual_http_process_and_same_volume_restart(owned_pg, record_property):
    record_property("durability_directory", str(owned_pg.directory))
    custody = owned_pg.cid, dict(owned_pg.volume)
    first = application_probe(owned_pg, "durability-create")
    run = first["detail"]["run"]
    assert run["state"] == "QUEUED" and run["attempt"] == run["generation"] == 0
    assert run["event_count"] == 1 and first["detail"]["result"] is None
    assert first.get("quota") == [1, 1, 0, 65536]
    reopened = application_probe(owned_pg, "durability-api")
    assert reopened["postmaster"] == first["postmaster"]
    owned_pg.revalidate()
    owned_pg.call("stop", "--timeout", "2", owned_pg.cid, timeout=5)
    outage = application_probe(owned_pg, "durability-outage")
    assert outage["error"] == "RUN_DB_UNAVAILABLE"
    owned_pg.restart()
    owned_pg.revalidate()
    assert (owned_pg.cid, owned_pg.volume) == custody
    restored = application_probe(owned_pg, "durability-read")
    assert restored["postmaster"] != first["postmaster"]
    for phase in (reopened, restored):
        assert phase["quota"] == first["quota"] and phase["detail"] == first["detail"]
        assert phase["wire_statuses"] == [200, 200, 200, 200, 200]
    assert first["wire_statuses"] == [202, 200, 200, 200, 200]
    assert outage["wire_statuses"] == [503]
    identities = [phase["api"] for phase in (first, reopened, outage, restored)]
    assert len({(a["pid"], a["start_ticks"], a["boot_id"]) for a in identities}) == 4
