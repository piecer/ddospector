"""A13: distinguish an empty store from readiness failures and stale reads."""

import json
from datetime import UTC, timedelta
from pathlib import Path
from uuid import uuid4

from http_state_probe import connect
from lease_recovery_probe import snapshot

RUNS = "/api/v1/offline-runs"
SEEDED = "SQL_SEEDED_ELAPSED_DEADLINE_NOT_REAL_300S"


def routes(run_id, key, query=""):
    path = RUNS + "/" + run_id
    return RUNS + query, path, RUNS + "/by-request/" + key, path + "/events"


def install_settings_mismatch(data):
    # Isolated API process. Never change the database's durability configuration.
    assert data["read_fault"] == "settings"
    from aiddos.runs import schema

    check = schema.settings

    async def mismatch(execute, *, owner=False):
        async def observe(sql):
            rows = await execute(sql)
            if "current_setting('fsync')" in sql:
                (row,) = rows
                assert row[3:] == ("on", "on", "on")
                with (Path(data["output"]) / "settings.log").open("a") as stream:
                    stream.write("observed on/on/on; injected off/on/on\n")
                return [(*row[:3], "off", *row[4:])]
            return rows

        await check(observe, owner=owner)

    schema.settings = mismatch


def _refuse(send, paths, label, code):
    refused = []
    for path in paths:
        status, error = send("GET", path, provenance=label)
        assert status == 503 and error["code"] == code, (path, status, error)
        refused.append(path)
    return len(set(refused))


def before_migration(data):
    from http_producer_probe import child, server

    output = Path(data["output"])
    with child(data, "unconfigured", [data["python"], "-m", "aiddos.runs.migrate"]) as process:
        assert process.wait(timeout=8) == 78
    assert json.loads((output / "unconfigured-stdout.log").read_bytes()) == {
        "schema_version": 1,
        "status": "REFUSED",
    }
    assert not (output / "unconfigured-stderr.log").read_bytes()
    with connect(data) as db, server(data, "api-before") as send:
        sql = "SELECT to_regnamespace('aiddos_runs_v1')"
        assert db.execute(sql).fetchone() == (None,)
        paths = routes(str(uuid4()), str(uuid4()))
        count = _refuse(send, paths, "UNMIGRATED", "RUN_DB_NOT_READY")
        assert db.execute(sql).fetchone() == (None,)
    (output / "unmigrated.json").write_text(json.dumps({"paths": paths, "count": count}))


def empty_store(request, data):
    output = Path(data["output"])
    paths = json.loads((output / "unmigrated.json").read_bytes())["paths"]
    with connect(data) as db:
        before = snapshot(db)
        assert list(map(len, before)) == [0, 0, 0, 0, 1]
        assert before[4] == [(True, 0, 0, 0, 0)]
        replies = [request("GET", path) for path in paths]
        assert replies[0] == (
            200,
            {
                "schema_version": 1,
                "after": 0,
                "through": 0,
                "limit": 20,
                "total": 0,
                "items": [],
                "next_after": None,
            },
        )
        assert all(code == 404 and error["code"] == "RUN_NOT_FOUND" for code, error in replies[1:])
        assert snapshot(db) == before
    (output / "healthy.json").write_text(json.dumps([code for code, _ in replies]))


def readiness(request, value, queued, data):
    from http_producer_probe import server

    output = Path(data["output"])
    paths = routes(queued["run"]["id"], value["request_id"])
    failures = {"schema": json.loads((output / "unmigrated.json").read_bytes())["count"]}
    with connect(data) as db:
        before = snapshot(db)
        for fault in ("config", "driver", "settings"):
            config = fault == "config"
            options = {"no_socket": True} if config else {"read_fault": fault}
            code = "RUN_DB_NOT_CONFIGURED" if config else "RUN_DB_NOT_READY"
            with server({**data, **options}, "api-" + fault) as send:
                failures[fault] = _refuse(send, paths, "REFUSAL_" + fault, code)
            assert snapshot(db) == before
        assert len((output / "settings.log").read_text().splitlines()) == len(paths)
        assert request("GET", paths[1]) == (200, queued)
        assert snapshot(db) == before
    return {"refusals": failures, "healthy": json.loads((output / "healthy.json").read_bytes())}


def _utc(value):
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def committed_reads(data, details):
    """Validate public fields against the committed tuples before the owned stop."""
    with connect(data) as db:
        started, now = db.execute("SELECT pg_postmaster_start_time(), clock_timestamp()").fetchone()
        rows = snapshot(db)
    assert list(map(len, rows)) == [3, 3, 5, 0, 1]
    assert rows[4] == [(True, 3, 1, 0, 3 * 65536)]
    expected = {}
    summaries = []
    for item, detail in zip(rows[0], details, strict=True):
        key, request_id, ordinal, raw, _, captured, digest = item
        (job,) = [row for row in rows[1] if row[0] == key]
        assert job[2:4] == (0, 0) and job[5] is None and job[12:] == (None, None, 0)
        assert job[8] == job[4] + timedelta(seconds=300)
        if ordinal > 1:
            assert job[8] < now
        events = [json.loads(body) for run, _, body in rows[2] if run == key]
        assert len(events) == job[10] and events[-1]["state"] == job[1]
        summary = {
            **json.loads(raw),
            "id": str(key),
            "ordinal": ordinal,
            "state": job[1],
            "task": "offline_manifest_v1",
            "snapshot_digest": digest,
            "attempt": 0,
            "generation": 0,
            "started_at": None,
            "created_at": _utc(job[4]),
            "updated_at": _utc(job[6]),
            "finished_at": _utc(job[7]) if job[7] else None,
            "deadline_at": _utc(job[8]),
            "cancel_requested_at": _utc(job[9]) if job[9] else None,
            "event_count": job[10],
            "failure_code": job[11],
        }
        assert summary["request_id"] == str(request_id)
        stored = {
            "schema_version": 1,
            "run": summary,
            "snapshot": json.loads(captured),
            "result": None,
        }
        # The third Run was aged after registration and has not been read yet.
        if ordinal < 3:
            assert stored == detail
        else:
            assert detail["run"]["id"] == str(key) and detail["snapshot"] == stored["snapshot"]
        summaries.append(summary)
        _, by_id, by_request, history = routes(str(key), str(request_id))
        expected[by_id] = expected[by_request] = stored
        expected[history] = {
            "schema_version": 1,
            "run_id": str(key),
            "after": 0,
            "limit": 16,
            "total": len(events),
            "items": events,
            "next_after": None,
        }
    expected[RUNS] = {
        "schema_version": 1,
        "after": 0,
        "through": len(summaries),
        "limit": 20,
        "total": len(summaries),
        "items": summaries,
        "next_after": None,
    }
    return started, rows, expected


def recovered(send, data, expected, rows):
    # No POST or worker between the independent pre-read and post-read snapshots.
    with connect(data) as db:
        assert snapshot(db) == rows
        seen = []
        for path, detail in expected.items():
            status, body = send("GET", path, provenance="RECOVERED_" + SEEDED)
            assert (status, body) == (200, detail), path
            if path == RUNS:
                seen = [item["state"] for item in body["items"]]
            assert snapshot(db) == rows, path
        return seen
