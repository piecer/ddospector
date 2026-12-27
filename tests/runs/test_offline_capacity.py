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


@pytest.mark.parametrize("first", ["close", "rollback"])
def test_staggered_cleanup_observation(owned_pg, record_property, first):
    """D7: compare the product record with an independent non-cancelling wait."""
    proof = _capacity(owned_pg, "observe-" + first, record_property)
    assert proof["observer"] == "OPERATION"
    assert proof["occupancy"] == [2, 2, 1, 0]
    assert proof["quota"] == [1, 1, 0, 65536]
    assert proof["closes"] == 2 and proof["rollbacks"] == 1
    earlier, later = proof["requests"]
    assert earlier["phase"] == first
    assert {row["phase"]: row["status"] for row in proof["requests"]} == {
        "close": 202,
        "rollback": 404,
    }
    for row in (earlier, later):
        for key in ("start_ns", "response_ns", "deadline_ns", "release_ns", "observed_ns"):
            assert type(row[key]) is int and row[key] >= 0
        assert row["deadline_ns"] - row["start_ns"] == 1_000_000_000
        assert row["start_ns"] <= row["response_ns"] < row["deadline_ns"]
        record = row["product"]
        for key in ("start_ns", "deadline_ns", "observed_ns"):
            assert type(record[key]) is int
        assert row["start_ns"] <= record["start_ns"] <= row["response_ns"]
        assert record["deadline_ns"] - record["start_ns"] == 1_000_000_000
        assert record["outcome"] == row["outcome"]
    a, b = earlier["product"], later["product"]
    assert a["deadline_ns"] <= a["observed_ns"] < later["release_ns"]
    assert later["release_ns"] <= b["observed_ns"] <= later["observed_ns"] < b["deadline_ns"]
    assert type(proof["drained_ns"]) is int
    assert earlier["response_ns"] < later["start_ns"] < earlier["deadline_ns"]
    assert later["response_ns"] < earlier["deadline_ns"]
    assert earlier["outcome"] == "STILL_HELD"
    assert later["outcome"] == "RETIRED"
    assert earlier["deadline_ns"] <= earlier["observed_ns"] < later["release_ns"]
    assert later["release_ns"] <= later["observed_ns"] < later["deadline_ns"]
    assert later["observed_ns"] < earlier["release_ns"] <= proof["drained_ns"]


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
