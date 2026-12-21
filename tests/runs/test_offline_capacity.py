"""A11: independent admission, custody and byte-boundary witnesses."""

import pytest
from offline_fixtures import application_probe

pytestmark = pytest.mark.requires_docker


def _capacity(owner, name, record):
    case = "capacity-" + name
    record("capacity_directory", str(owner.directory / ("application-" + case)))
    result = application_probe(owner, case)
    assert result["case"] == case and result["unowned_denied"]
    assert result["drain"] == {
        "schema_version": 1,
        "kind": "s02_api_drain",
        "outcome": "CLEAN",
        "retained_operations": 0,
        "source_pending": 0,
        "db_pending": 0,
        "disposal_unconfirmed": 0,
    }
    return result["capacity"]


def test_final_queue_and_retention_places_are_atomic(owned_pg, record_property):
    proof = _capacity(owned_pg, "admission", record_property)
    assert proof["queue"] == [202, 429, 429, 429]
    assert proof["retention"] == [202, 409, 409, 409]
    assert proof["contenders"] == [4, 4]
    assert proof["quota"] == [
        [15, 15, 0, 983040],
        [16, 16, 0, 1048576],
        [16, 0, 0, 1048576],
        [127, 15, 0, 8323072],
        [128, 16, 0, 8388608],
        [128, 0, 0, 8388608],
    ]
    assert proof["heartbeat_counts"] == [2, 2, 2]
    assert proof["terminal"] == {"SUCCEEDED": 1, "FAILED": 1, "CANCELLED": 126}
    assert proof["events"] == 260 and proof["longest"] == 5


@pytest.mark.parametrize("mode", ["source", "queued", "driver"])
def test_only_actual_retirement_refunds_one_slot(owned_pg, mode, record_property):
    proof = _capacity(owned_pg, mode, record_property)
    assert proof["occupancy"] == [4, 4, 4, 3, 4, 0]
    assert proof["busy"] == [429, 429, 429, 429]
    assert proof["grace_ms"] > 1000 and max(proof["busy_ms"]) < 1000
    assert proof["submissions"] == (2 if mode == "driver" else 4)
    assert proof["connections"] == proof["closes"] == 5
    assert proof["cancelled"] == (0 if mode == "driver" else 4)
    assert proof["queued"] == (2 if mode == "queued" else 0)
    assert proof["rollbacks"] == (2 if mode == "driver" else 0)
    assert proof["quota"] == ([2, 2, 0, 131072] if mode == "driver" else [0, 0, 0, 0])


def test_exact_capacity_and_overflow_are_distinct(owned_pg, record_property):
    proof = _capacity(owned_pg, "bounds", record_property)
    assert proof["request"] == [202, 413]
    assert proof["scenario_bytes"] == 8192
    assert 0 < proof["max_run_error_bytes"] <= 1024
    assert proof["storage"] == {"request": 1024, "snapshot": 12288, "result": 8192, "event": 512}
    assert proof["event_sequence"] == [16, 17]
    assert proof["encoded"] == {
        "summary": [4096, 503],
        "detail": [32768, 503],
        "list": [131072, 503],
        "events": [16384, 503],
    }
    assert proof["result"] == [8192, "ResultLimitExceeded"]
    assert proof["quota"] == [1, 1, 0, 65536]
