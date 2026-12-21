"""A15: separate SQL authority, retained data and disposal from worker recovery."""

import hashlib
import json

import pytest
from offline_fixtures import application_probe

from tools import s02_harness as h

pytestmark = pytest.mark.requires_docker


def _check(owner, record_property, name):
    case = "integrity-" + name
    record_property("integrity_directory", str(owner.directory / ("application-" + case)))
    result = application_probe(owner, case)
    assert result["case"] == case and result["unowned_denied"]
    retained = int(name.endswith("-open"))
    assert result["drain"] == {
        "schema_version": 1,
        "kind": "s02_api_drain",
        "outcome": "INCOMPLETE" if retained else "CLEAN",
        "retained_operations": retained,
        "source_pending": 0,
        "db_pending": 0,
        "disposal_unconfirmed": retained,
    }
    # Accept only the known native warning prefix and one bounded drain line.
    launch = json.loads((owner.directory / ("application-" + case) / "launch.json").read_bytes())
    line = json.dumps(result["drain"], sort_keys=True, separators=(",", ":")).encode() + b"\n"
    warnings, extra = divmod(launch["stderr_bytes"] - len(line), len(h.WARNING))
    assert not launch["stdout"] and len(line) <= 512 and extra == 0 and 0 <= warnings <= 128
    assert hashlib.sha256(h.WARNING * warnings + line).hexdigest() == launch["stderr_sha256"]
    return result["integrity"]


def test_runtime_grants_are_not_immutability_proof(owned_pg, record_property):
    proof = _check(owned_pg, record_property, "authority")
    assert proof["grants"] == {
        "schema_version": ["SELECT"],
        "quota": ["SELECT", "UPDATE"],
        "inputs": ["SELECT", "INSERT"],
        "jobs": ["SELECT", "INSERT", "UPDATE"],
        "results": ["SELECT", "INSERT"],
        "events": ["SELECT", "INSERT"],
    }
    labels = {"create"}
    for name in ("inputs", "events", "results", "jobs"):
        labels.update(name + "-" + op for op in ("alter", "truncate", "delete", "update"))
    assert proof["denials"] == dict.fromkeys(labels - {"jobs-update"}, "42501")
    assert set(proof["triggers"]) == {
        "inputs-update",
        "inputs-delete",
        "results-update",
        "results-delete",
        "events-update",
        "events-delete",
        "jobs-delete",
        "id",
        "created",
        "deadline",
        "started",
        "cancelled",
        "terminal",
        "finished",
    }
    assert set(proof["triggers"].values()) == {"23514"}
    checks = "attempt event_count generation state owner step failure empty reservation accounting"
    assert proof["constraints"] == {
        **dict.fromkeys(checks.split(), "23514"),
        "orphan": "23503",
        "duplicate": "23505",
    }
    assert proof["unchanged"]


def test_corrupt_retained_bytes_are_never_consumed_or_repaired(owned_pg, record_property):
    proof = _check(owned_pg, record_property, "records")
    cases = {
        "request-bytes",
        "request-digest",
        "request-canonical",
        "snapshot-bytes",
        "snapshot-digest",
        "snapshot-link",
        "event-bytes",
        "event-sequence",
        "result-bytes",
        "result-digest",
        "result-content",
    }
    assert set(proof["refused"]) == cases
    paths = ("detail", "request", "list", "events", "replay", "cancel")
    for routes in proof["refused"].values():
        assert routes == dict.fromkeys(paths, 503)
    assert proof["controls"] == [200] * 6
    assert proof["rechecked"] == dict.fromkeys(paths, 200)
    assert proof["preserved"]


@pytest.mark.parametrize("phase", ["abort", "commit"])
@pytest.mark.parametrize("outcome", ["closed", "open"])
def test_cleanup_does_not_replace_admission_outcome(owned_pg, record_property, phase, outcome):
    proof = _check(owned_pg, record_property, phase + "-" + outcome)
    aborted = phase == "abort"
    assert proof["status"] == (429 if aborted else 202)
    assert proof["primary"] == ("55P03" if aborted else None)
    assert proof["attempts"] == (["rollback", "close"] if aborted else ["close"])
    assert proof["secondary"] == (["ROLLBACK_ERROR", "CLOSE_ERROR"] if aborted else ["CLOSE_ERROR"])
    assert proof["grace_ms"] > 1000
    assert proof["occupancy"] == [1, 1, int(outcome == "open")]
    assert proof["quota"] == ([0, 0, 0, 0] if aborted else [1, 1, 0, 65536])


def test_selected_worker_refusals_and_modeled_disposal(owned_pg, record_property):
    proof = _check(owned_pg, record_property, "worker")
    assert proof["refusals"] == {"unconfigured": 78, "corrupt": 75}
    assert proof["unchanged"]
    assert proof["models"] == {
        "resolved": ["LOCK_NOT_AVAILABLE", "FAILED", "FAILED_CLOSED", 75],
        "unconfirmed": ["LOCK_NOT_AVAILABLE", "FAILED", "FAILED_UNCONFIRMED", 75],
        "unexpected": ["REPOSITORY_UNEXPECTED", "OK", "CLOSED", 75],
    }
