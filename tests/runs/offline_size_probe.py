"""A11: separate real payloads, rolled-back SQL fixtures and encoder controls."""

import json
from unittest.mock import patch
from uuid import uuid4

import psycopg
from lease_recovery_probe import snapshot

from aiddos.api.errors import ERRORS, error_response
from aiddos.runs import offline, queries, repository
from tests.api.scenario_producer import canonical

RUNS = "/api/v1/offline-runs"


def _primitive(db, statement, params, expected):
    # Even the accepted SQL-only control must not become application data.
    try:
        with db.transaction():
            assert db.execute(statement, params).rowcount == 1
            raise psycopg.Rollback()
    except psycopg.errors.CheckViolation:
        assert not expected
    else:
        assert expected


def _storage(db, run_id):
    limits = {"request": 1024, "snapshot": 12288, "result": 8192, "event": 512}
    for field, cap in limits.items():
        for size in (cap, cap + 1):
            raw = b"x" * size
            if field in {"request", "snapshot"}:
                statement = "INSERT INTO aiddos_runs_v1.inputs VALUES(%s,%s,2,%s,%s,%s,%s)"
                args = (
                    uuid4(),
                    uuid4(),
                    raw if field == "request" else b"{}",
                    "a" * 64,
                    raw if field == "snapshot" else b"{}",
                    "b" * 64,
                )
            elif field == "result":
                statement = "INSERT INTO aiddos_runs_v1.results VALUES(%s,%s)"
                args = (run_id, raw)
            else:
                statement = "INSERT INTO aiddos_runs_v1.events VALUES(%s,2,%s)"
                args = (run_id, raw)
            _primitive(db, statement, args, size == cap)
    sequence = [16, 17]
    for seq in sequence:
        _primitive(
            db,
            "INSERT INTO aiddos_runs_v1.events VALUES(%s,%s,%s)",
            (run_id, seq, b"{}"),
            seq == 16,
        )
        _primitive(
            db,
            "UPDATE aiddos_runs_v1.jobs SET event_count=%s WHERE run_id=%s",
            (seq, run_id),
            seq == 16,
        )
    return limits, sequence


async def _encoded(client, path, detail):
    # Closed schemas cannot naturally fill these containers. Only alter the
    # selected serialization, never the guard, route or stored value.
    observations = {}
    for label, module, url, cap, key in (
        ("summary", repository, path, 4096, "ordinal"),
        ("detail", repository, path, 32768, "snapshot"),
        ("list", queries, RUNS, 131072, "through"),
        ("events", queries, path + "/events", 16384, "run_id"),
    ):
        ordinary = await client.get(url)
        assert ordinary.status_code == 200
        sizes = []
        for size in (cap, cap + 1):

            def padded(obj, key=key, size=size, sizes=sizes):
                raw = canonical(obj)
                if isinstance(obj, dict) and key in obj:
                    assert len(raw) < size
                    raw = raw.ljust(size)
                    sizes.append(len(raw))
                return raw

            with patch.object(module, "canonical", padded):
                reply = await client.get(url)
            if size == cap:
                assert reply.status_code == 200 and reply.json() == ordinary.json()
                if label == "summary":
                    assert reply.content == canonical(detail)
                else:
                    assert reply.content == ordinary.content.ljust(cap)
            else:
                assert reply.status_code == 503 and reply.json()["code"] == "RUN_STATE_CORRUPT"
                assert len(reply.content) <= 1024
                observations[label] = [sizes[0], reply.status_code]
        assert sizes == [cap, cap + 1]
    return observations


def _result(captured):
    original = offline.compile_manifest(captured)
    with patch.object(offline, "canonical", return_value=original.ljust(8192)):
        exact = offline.compile_manifest(captured)
        assert len(exact) == 8192 and json.loads(exact) == json.loads(original)
    with patch.object(offline, "canonical", return_value=exact + b" "):
        try:
            offline.compile_manifest(captured)
        except offline.ResultLimitExceeded as exc:
            return [len(exact), type(exc).__name__]
    raise AssertionError("oversized manifest accepted")


async def bounds(client, db, value):
    headers = {"Content-Type": "application/json"}
    wire = canonical(value).ljust(1024)
    assert len(wire) == 1024
    accepted = await client.post(RUNS, content=wire, headers=headers)
    assert accepted.status_code == 202
    detail = accepted.json()
    run_id = detail["run"]["id"]
    before = snapshot(db)
    assert list(map(len, before)) == [1, 1, 1, 0, 1]
    assert before[0][0][3] == canonical(value) and before[0][0][5] == canonical(detail["snapshot"])
    overflow = await client.post(RUNS, content=wire + b" ", headers=headers)
    assert overflow.status_code == 413 and overflow.json()["code"] == "RUN_BODY_TOO_LARGE"
    error_sizes = [len(error_response(code).body) for code in ERRORS if code.startswith("RUN_")]
    assert 0 < max(error_sizes) <= 1024
    limits, sequence = _storage(db, run_id)
    assert snapshot(db) == before
    responses = await _encoded(client, RUNS + "/" + run_id, detail)
    assert (await client.get(RUNS + "/" + run_id)).content == accepted.content
    assert snapshot(db) == before
    return {
        "request": [accepted.status_code, overflow.status_code],
        "scenario_bytes": len(canonical(detail["snapshot"]["scenario"])),
        "max_run_error_bytes": max(error_sizes),
        "storage": limits,
        "event_sequence": sequence,
        "encoded": responses,
        "result": _result(detail["snapshot"]),
        "quota": before[4][0][1:],
    }
