"""A16 producer gate. Bind the completed capture before launching any consumer."""

import hashlib
import json
import os

import pytest
from offline_fixtures import application_probe

pytestmark = pytest.mark.requires_docker


def test_fresh_offline_client_wire(owned_pg, record_property):
    directory = owned_pg.directory / "application-client-wire"
    record_property("client_wire_directory", str(directory))
    result = application_probe(owned_pg, "client-wire")
    assert result["unowned_denied"] and result["case"] == "client-wire"
    proof = result["client_wire"]
    assert proof["source_bytes"] == 8192
    assert proof["worker_exit"] == 0
    assert set(proof["states"]) == {
        "QUEUED",
        "RUNNING",
        "CANCEL_REQUESTED",
        "CANCELLED",
        "FAILED",
        "TIMED_OUT",
        "SUCCEEDED",
    }
    assert set(proof["kinds"]) == {"create", "cancel", "detail", "request", "events", "list"}
    assert proof["receipts"] == ["initial", "queued", "terminal"]
    for server in ("api", "ack", "config", "unavailable"):
        start = json.loads((directory / f"{server}-started.json").read_bytes())
        exit_record = json.loads((directory / f"{server}-exit.json").read_bytes())
        assert start["identity"] == exit_record["identity"]
        assert exit_record["reaped"] and exit_record["absent"] and not exit_record["rescued"]
        (drain,) = [
            json.loads(line)
            for line in (directory / f"{server}-stderr.log").read_bytes().splitlines()
            if b'"s02_api_drain"' in line
        ]
        assert drain["outcome"] == "CLEAN"
        for key in ("retained_operations", "source_pending", "db_pending", "disposal_unconfirmed"):
            assert drain[key] == 0
    wire = (directory / "wire.json").read_bytes()
    entries = json.loads(wire)
    if invocation := os.environ.get("S02_RUNS_INVOCATION"):
        record_property("runs_invocation", invocation)
        record_property("wire_sha256", hashlib.sha256(wire).hexdigest())
    assert proof["entry_count"] == len(entries) == len({entry["label"] for entry in entries})
    # Browser geometry needs real ordered pages, including intermediate states.
    pages = {e["label"]: e for e in entries if e["context"]["kind"] == "events"}
    assert set(pages) == {
        "history", "history-queued", "history-cancelled", "history-failed", "history-timed-out",
        "history-running", "history-requeued", "history-pending",
    }
    by_label = {e["label"]: e for e in entries}

    def body(row):
        path = directory / "producer-corpus" / row["folder"] / (row["file"] + ".body")
        return json.loads(path.read_bytes())

    for label, row in pages.items():
        run = body(by_label["terminal" if label == "history" else label[8:]])["run"]
        page = body(row)
        assert row["context"]["id"] == page["run_id"] == run["id"]
        assert page["total"] == len(page["items"]) == run["event_count"]
        assert page["items"][0]["at"] == run["created_at"]
        last = page["items"][-1]
        assert last["at"] == run["updated_at"]
        assert all(last[k] == run[k] for k in ("state", "attempt", "generation"))
    assert {
        e["label"]: e["context"]["status"] for e in entries if e["label"].startswith("sql-")
    } == {
        "sql-control": 200,
        "sql-record": 503,
        "sql-record-link": 503,
        "sql-snapshot": 503,
        "sql-snapshot-link": 503,
        "sql-result": 503,
        "sql-result-link": 503,
    }
    assert {entry["expected"] for entry in entries} == {
        "ACCEPT",
        "LIVE_NOT_AVAILABLE",
        "RUN_DB_NOT_CONFIGURED",
        "RUN_DB_NOT_READY",
        "RUN_DB_UNAVAILABLE",
        "RUN_COMMIT_UNCERTAIN",
        "RUN_BUSY",
        "RUN_RETENTION_FULL",
        "RUN_NOT_FOUND",
        "RUN_SOURCE_NOT_FOUND",
        "RUN_SOURCE_CONFLICT",
        "SCENARIO_STATE_CORRUPT",
        "SCENARIO_STATE_UNAVAILABLE",
        "RUN_IDEMPOTENCY_CONFLICT",
        "RUN_BODY_TOO_LARGE",
        "VALIDATION_ERROR",
        "RUN_QUEUE_FULL",
        "RUN_STATE_CORRUPT",
    }
