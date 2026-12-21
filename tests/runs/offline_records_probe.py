"""A15: separate canonical encoding, digest and semantic-linkage controls."""

import hashlib
import json
from uuid import uuid4

from lease_recovery_probe import snapshot

from tests.api.scenario_producer import canonical, digest

RUNS = "/api/v1/offline-runs"
CORRUPT = canonical(
    {
        "code": "RUN_STATE_CORRUPT",
        "message": "Retained offline run data is invalid; no repair was performed.",
    }
)


def _other(value):
    return ("1" if value[0] == "0" else "0") + value[1:]


def _fixture(db, seed, ordinal, fault):
    # Insert a new SQL-only copy. Never disable a trigger or change the original Run.
    original, _, _, request, _, captured, snap_digest = seed[0][1]
    (job,) = [row for row in seed[1] if row[0] == original]
    (result,) = [raw for key, raw in seed[3] if key == original]
    events = [(seq, raw) for key, seq, raw in seed[2] if key == original]
    assert job[1] == "SUCCEEDED" and job[10] == len(events) and job[12:14] == (None, None)
    key, token = uuid4(), uuid4()
    value = {**json.loads(request), "request_id": str(token)}
    raw_request = canonical(value)
    if fault == "request-bytes":
        raw_request = b"\xff"
    if fault == "request-canonical":
        raw_request += b" "
    if fault == "snapshot-link":
        raw_request = canonical({**value, "scenario_id": str(uuid4())})
    # A stale digest must not accidentally mask a byte or linkage test.
    request_digest = hashlib.sha256(raw_request).hexdigest()
    if fault == "request-digest":
        request_digest = _other(request_digest)
    if fault == "snapshot-bytes":
        captured = b"\xff"
    if fault == "snapshot-digest":
        snap_digest = _other(snap_digest)
    if fault == "event-bytes":
        events[0] = (1, b"\xff")
    if fault == "event-sequence":
        events[0] = (1, canonical({**json.loads(events[0][1]), "seq": True}))
    if fault == "result-bytes":
        result = b"\xff"
    if fault == "result-digest":
        obj = json.loads(result)
        result = canonical({**obj, "digest": _other(obj["digest"])})
    if fault == "result-content":
        obj = {**json.loads(result), "evaluation": "INVALID"}
        result = canonical({**obj, "digest": digest(obj)})
    with db.transaction():
        db.execute(
            "INSERT INTO aiddos_runs_v1.inputs VALUES(%s,%s,%s,%s,%s,%s,%s)",
            (key, token, ordinal, raw_request, request_digest, captured, snap_digest),
        )
        db.execute(
            "INSERT INTO aiddos_runs_v1.jobs VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            (key, *job[1:]),
        )
        for seq, raw in events:
            db.execute("INSERT INTO aiddos_runs_v1.events VALUES(%s,%s,%s)", (key, seq, raw))
        db.execute("INSERT INTO aiddos_runs_v1.results VALUES(%s,%s)", (key, result))
        db.execute(
            "UPDATE aiddos_runs_v1.quota SET retained_count=retained_count+1,"
            "reserved_bytes=reserved_bytes+65536"
        )
    return str(key), value


def _requests(client, key, value, ordinal):
    path = RUNS + "/" + key
    yield "detail", client.get(path)
    yield "request", client.get(RUNS + "/by-request/" + value["request_id"])
    yield "list", client.get(RUNS + f"?after={ordinal - 1}&through={ordinal}")
    yield "events", client.get(path + "/events")
    yield "replay", client.post(RUNS, json=value)
    yield "cancel", client.post(path + "/cancel", json={})


def records(client, db):
    seed = snapshot(db)
    faults = (
        "control",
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
    )
    refused = {}
    controls = []
    original = {}
    control = None
    for ordinal, fault in enumerate(faults, 3):
        key, value = _fixture(db, seed, ordinal, fault)
        if fault == "control":
            control = (key, value, ordinal)
        before = snapshot(db)
        assert before[4] == [(True, ordinal, 1, 0, ordinal * 65536)]
        for route, response in _requests(client, key, value, ordinal):
            assert response.headers["cache-control"] == "no-store"
            if fault == "control":
                assert response.status_code == 200
                controls.append(response.status_code)
                original[route] = response.content
                body = response.json()
                if route == "events":
                    assert body["run_id"] == key and body["total"] == 5
                elif route == "list":
                    assert [row["id"] for row in body["items"]] == [key]
                else:
                    assert body["run"]["id"] == key and body["run"]["state"] == "SUCCEEDED"
            else:
                assert response.status_code == 503 and response.content == CORRUPT, (fault, route)
                refused.setdefault(fault, {})[route] = response.status_code
            assert snapshot(db) == before, (fault, route)
    # Unrelated damaged rows must not poison any of the six healthy paths.
    assert control is not None
    rechecked = {}
    for route, response in _requests(client, *control):
        assert response.headers["cache-control"] == "no-store"
        assert response.status_code == 200 and response.content == original[route], route
        assert snapshot(db) == before, route
        rechecked[route] = response.status_code
    page = client.get(RUNS + "?through=2")
    assert page.status_code == 200
    assert [row["id"] for row in page.json()["items"]] == [str(row[0]) for row in seed[0]]
    return {
        "controls": controls,
        "rechecked": rechecked,
        "refused": refused,
        "preserved": snapshot(db) == before,
    }
