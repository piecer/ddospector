"""A02: bind one untouched queue entry to real HTTP and independent PG reads."""

import hashlib
import json
import time
from datetime import UTC, timedelta
from pathlib import Path

import psycopg
from http_producer_probe import child, create_source, server
from lease_recovery_probe import snapshot

from tests.api.scenario_producer import canonical, digest
from tools import s02_harness as h

RUNS = "/api/v1/offline-runs"


def _time(value):
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _read(data, label, *, starting=False):
    # Retry connection readiness only on the owned, freshly restarted server.
    params = h.connection_parameters(Path(data["socket"]))
    until = time.monotonic() + 8
    while True:
        try:
            db = psycopg.connect(**params, autocommit=True)
            break
        except psycopg.OperationalError:
            if not starting or time.monotonic() >= until:
                raise
            time.sleep(0.1)
    with db:
        assert db.info.server_version // 10000 == 16
        identity = db.execute(
            "SELECT pg_postmaster_start_time(), pg_backend_pid(), inet_server_addr(), "
            "current_setting('fsync'), current_setting('full_page_writes'), "
            "current_setting('synchronous_commit')"
        ).fetchone()
        assert identity is not None
        started, backend, address, *settings = identity
        assert address is None and settings == ["on", "on", "on"]
        rows = snapshot(db)  # One read-only REPEATABLE READ across all five tables.
    assert db.closed
    assert list(map(len, rows)) == [1, 1, 1, 0, 1]
    assert rows[4] == [(True, 1, 1, 0, 65536)]
    run_id, key, ordinal, raw, request_hash, captured, snapshot_hash = rows[0][0]
    job = rows[1][0]
    created = job[4]
    deadline = created + timedelta(seconds=300)
    assert job[:4] == (run_id, "QUEUED", 0, 0)
    assert job[4:10] == (created, None, created, None, deadline, None)
    # One event, no failure, owner token or lease, no progress.
    assert job[10:] == (1, None, None, None, 0)
    assert rows[2][0][:2] == (run_id, 1) and ordinal == 1
    assert run_id.version == 4 and key.version == 4
    assert request_hash == hashlib.sha256(raw).hexdigest()
    output = Path(data["output"]) / label
    output.mkdir()
    for name, value in (("request", raw), ("snapshot", captured), ("event", rows[2][0][2])):
        (output / name).write_bytes(value)
    observation = {
        "postmaster": _time(started),
        "backend": backend,
        "row_counts": dict(
            zip(("inputs", "jobs", "events", "results", "quota"), map(len, rows), strict=True)
        ),
        "job": {
            "state": job[1],
            "attempt": job[2],
            "generation": job[3],
            "event_count": job[10],
            "has_owner": job[12] is not None,
            "has_lease": job[13] is not None,
            "step": job[14],
        },
        "run_id": str(run_id),
        "request_id": str(key),
        "request_digest": request_hash,
        "snapshot_digest": snapshot_hash,
        "created_at": _time(created),
        "deadline_at": _time(deadline),
        "quota": list(rows[4][0][1:]),
    }
    (output / "sql.json").write_bytes(canonical(observation))
    return observation, rows


def _compare(sql, rows, first, *, restarted):
    original = json.loads((first / "sql.json").read_bytes())
    assert (sql["postmaster"] != original["postmaster"]) is restarted
    assert rows[0][0][3] == (first / "request").read_bytes()
    assert rows[0][0][5] == (first / "snapshot").read_bytes()
    assert rows[2][0][2] == (first / "event").read_bytes()
    assert sql == {**original, "postmaster": sql["postmaster"], "backend": sql["backend"]}


def _expected(value, sql, rows, state):
    # Derive the public bytes from the source and the DB clock, not the response decoder.
    registry = json.loads(state.with_name(state.name + ".scenarios.json").read_bytes())
    scenario = registry["scenarios"][0]["versions"][0]
    assert registry["revision"] == 1 and scenario["digest"] == digest(scenario)
    expected = {
        "request_id": sql["request_id"],
        "mode": "OFFLINE",
        "scenario_id": scenario["id"],
        "scenario_version": scenario["version"],
        "scenario_digest": scenario["digest"],
    }
    assert canonical(value) == rows[0][0][3] == canonical(expected)
    captured = {
        "schema_version": 1,
        "task": "offline_manifest_v1",
        "source_revision": registry["revision"],
        "scenario": scenario,
    }
    captured["digest"] = digest(captured)
    assert captured["digest"] == sql["snapshot_digest"]
    assert canonical(captured) == rows[0][0][5]
    summary = {
        **value,
        "id": sql["run_id"],
        "ordinal": 1,
        "task": captured["task"],
        "state": "QUEUED",
        "attempt": 0,
        "generation": 0,
        "snapshot_digest": captured["digest"],
        "created_at": sql["created_at"],
        "updated_at": sql["created_at"],
        "deadline_at": sql["deadline_at"],
        "event_count": 1,
        "started_at": None,
        "finished_at": None,
        "cancel_requested_at": None,
        "failure_code": None,
    }
    event = {
        "seq": 1,
        "at": sql["created_at"],
        "type": "QUEUED",
        "state": "QUEUED",
        "attempt": 0,
        "generation": 0,
        "reason": None,
    }
    assert rows[2][0][2] == canonical(event)
    return {"schema_version": 1, "run": summary, "snapshot": captured, "result": None}, event


def _check_wire(data, expected):
    corpus = Path(data["output"]) / "producer-corpus" / (data["case"] + "-api")
    statuses = []
    for path in sorted(corpus.glob("*.json")):
        record = json.loads(path.read_bytes())
        if not record["path"].startswith(RUNS):
            continue
        assert record["source"] == data["source"] and record["worker_witness"] is False
        body = path.with_suffix(".body").read_bytes()
        assert record["body_sha256"] == hashlib.sha256(body).hexdigest()
        assert record["headers"]["content-type"] == "application/json"
        method, route, raw, status, reply = expected[len(statuses)]
        assert (record["method"], record["path"], record["status"]) == (method, route, status)
        assert record["request_hex"] == (raw.hex() if raw is not None else None)
        assert body == canonical(reply), route
        statuses.append(status)
    assert len(statuses) == len(expected)
    return statuses


def _pages(detail, event):
    run = detail["run"]
    path = RUNS + "/" + run["id"]
    page = {"schema_version": 1, "after": 0, "limit": 1, "total": 1, "next_after": None}
    yield RUNS + "/by-request/" + run["request_id"], detail
    yield path, detail
    yield RUNS + "?limit=1", {**page, "through": 1, "items": [run]}
    yield path + "/events?limit=1", {**page, "run_id": run["id"], "items": [event]}


def _retired(output):
    # A rescued process is not a clean shutdown or a valid restart boundary.
    start = json.loads((output / "api-started.json").read_bytes())
    exit_record = json.loads((output / "api-exit.json").read_bytes())
    assert start["identity"] == exit_record["identity"]
    assert exit_record["actual_exit"] == -15 and exit_record["reaped"] and exit_record["absent"]
    assert not exit_record["rescued"]
    assert exit_record["stdout_closed"] and exit_record["stderr_closed"]
    (drain,) = [
        json.loads(line)
        for line in (output / "api-stderr.log").read_bytes().splitlines()
        if b'"s02_api_drain"' in line
    ]
    assert drain["outcome"] == "CLEAN"
    for key in ("retained_operations", "source_pending", "db_pending", "disposal_unconfirmed"):
        assert drain[key] == 0
    return start["identity"]


def durable_http(handoff, output, result):
    phase = handoff["case"].removeprefix("durability-")
    assert phase in {"create", "api", "outage", "read"}
    state = output.parent / "durable-draft.json"
    sources = (state, state.with_name(state.name + ".scenarios.json"))
    data = {**handoff, "state": str(state), "environment": h.child_environment(output)}
    origin = output.parent / "application-durability-create"
    expected = []
    if phase == "create":
        with child(
            data,
            "migration",
            [data["python"], "-m", "aiddos.runs.migrate"],
            extra={"AIDDOS_RUN_DB_SOCKET": data["socket"]},
        ) as process:
            assert process.wait(timeout=15) == 0
    else:
        saved = json.loads((origin / "result.json").read_bytes())
        value = saved["request"]
        original_detail = saved["detail"]
        assert all(path.read_bytes() == (origin / path.name).read_bytes() for path in sources)
        if phase != "outage":
            # Before starting the new API, in particular before any replay can repair a loss.
            sql, rows = _read(data, "before", starting=phase == "read")
            _compare(sql, rows, origin / "before", restarted=phase == "read")
    with server(data) as request:
        if phase == "create":
            value = create_source(request)
            for path in sources:
                (origin / path.name).write_bytes(path.read_bytes())
            raw = canonical(value)
            status, original_detail = request("POST", RUNS, raw)
            assert status == 202
            sql, rows = _read(data, "before")
            expected.append(("POST", RUNS, raw, 202, original_detail))
        if phase == "outage":
            by_key = RUNS + "/by-request/" + value["request_id"]
            error = {"code": "RUN_DB_UNAVAILABLE", "message": "Offline run storage is unavailable."}
            assert request("GET", by_key) == (503, error)
            expected.append(("GET", by_key, None, 503, error))
            result["error"] = error["code"]
        else:
            detail, event = _expected(value, sql, rows, state)
            assert canonical(original_detail) == canonical(detail)
            for route, reply in _pages(detail, event):
                assert request("GET", route) == (200, reply)
                expected.append(("GET", route, None, 200, reply))
            if phase != "create":
                current, stored = _read(data, "before-replay")
                assert stored == rows and current["postmaster"] == sql["postmaster"]
                raw = canonical(value)
                assert request("POST", RUNS, raw) == (200, detail)
                expected.append(("POST", RUNS, raw, 200, detail))
            result.update(
                request=value, detail=detail, quota=sql["quota"], postmaster=sql["postmaster"]
            )
    result["api"] = _retired(output)
    assert all(path.read_bytes() == (origin / path.name).read_bytes() for path in sources)
    if phase != "outage":
        after, stored = _read(data, "after")
        assert stored == rows and after["postmaster"] == sql["postmaster"]
    result["wire_statuses"] = _check_wire(data, expected)
    (output / "result.json").write_bytes(canonical(result))
