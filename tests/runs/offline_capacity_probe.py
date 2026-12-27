"""A11: exercise admission with real commits and independent, read-only SQL snapshots."""

import asyncio
import json
from collections import Counter
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import httpx2
import psycopg
from fastapi.testclient import TestClient
from lease_recovery_probe import h, snapshot
from offline_replay_probe import maximum_version

from aiddos.api.app import create_app
from aiddos.runs import offline, repository, transitions
from aiddos.runs.lifetime import manager
from aiddos.runs.migrate import migrate
from aiddos.runs.worker_connection import ConnectionOwner
from tests.api.scenario_producer import canonical, definition, register_targets

RUNS = "/api/v1/offline-runs"


def _request(scenario):
    return {
        "request_id": str(uuid4()),
        "mode": "OFFLINE",
        "scenario_id": scenario["id"],
        "scenario_version": scenario["version"],
        "scenario_digest": scenario["digest"],
    }


async def _settle():
    # A returned response is not proof that the backend connection was released.
    tasks = [op.coordinator for op in manager().operations]
    if tasks:
        _, pending = await asyncio.wait(tasks, timeout=3)
        assert not pending
        for task in tasks:
            task.result()
    assert not manager().operations


async def _race(client, db, scenario, *, status, code):
    # Align four fresh keys after the initial lookup and capture, immediately
    # before the actual locked quota read. Never replace the SQL decision.
    await _settle()
    baseline = snapshot(db)
    assert baseline[4] == [(True, len(baseline[0]), 15, 0, len(baseline[0]) * 65536)]
    gate = asyncio.Barrier(4)
    native = repository.quota
    contenders = [_request(scenario) for _ in range(4)]
    arrivals = set()

    async def compete(op, *, lock=False):
        if lock:
            assert op.source_future.done() and not op.commit_issued
            arrivals.add(op.connection.info.backend_pid)
            await asyncio.wait_for(gate.wait(), 1.5)
        return await native(op, lock=lock)

    with patch.object(repository, "quota", compete):
        replies = await asyncio.gather(*(client.post(RUNS, json=v) for v in contenders))
    await _settle()
    assert len(arrivals) == 4
    statuses = sorted(reply.status_code for reply in replies)
    assert statuses == [202, status, status, status]
    after = snapshot(db)
    assert after[0][:-1] == baseline[0]
    added_id = after[0][-1][0]
    for index in (1, 2):
        assert [row for row in after[index] if row[0] != added_id] == baseline[index]
        assert len(after[index]) == len(baseline[index]) + 1
    assert after[3] == baseline[3]
    assert after[4] == [(True, len(baseline[0]) + 1, 16, 0, (len(baseline[0]) + 1) * 65536)]
    for value, reply in zip(contenders, replies, strict=True):
        lookup = await client.get(RUNS + "/by-request/" + value["request_id"])
        if reply.status_code == 202:
            winner = reply.json()["run"]
            assert winner["request_id"] == value["request_id"]
            assert winner["ordinal"] == len(after[0]) and after[0][-1][3] == canonical(value)
            assert lookup.status_code == 200 and lookup.content == reply.content
            assert str(after[0][-1][0]) == winner["id"]
            replay = await client.post(RUNS, json=value)
            assert replay.status_code == 200 and replay.content == reply.content
        else:
            assert reply.json()["code"] == code
            assert lookup.status_code == 404 and lookup.json()["code"] == "RUN_NOT_FOUND"
    denied = await client.post(RUNS, json=_request(scenario))
    assert denied.status_code == status and denied.json()["code"] == code
    assert snapshot(db) == after
    return winner["id"], statuses, len(arrivals)


async def _publish(db, params, ids):
    # Real transitions, one selected claim at a time. No daemon, clock changes
    # or direct fixture writes. The second terminal failure is supplied explicitly.
    owner = ConnectionOwner()
    owner.compute = asyncio.to_thread
    counts = []
    try:
        await owner.acquire(psycopg, params)
        for index, run_id in enumerate(ids):
            claim = await transitions.claim(owner, run_id=run_id)
            assert claim and str(claim["run_id"]) == run_id
            stored = snapshot(db)
            assert stored[4] == [(True, 16, 16 - index, 1, 1048576)]
            if index:
                await transitions.publish(owner, claim, 0, failure="OFFLINE_PREPARATION_FAILED")
            else:
                job = next(row for row in stored[1] if str(row[0]) == run_id)
                peers = [row for row in stored[1] if row[0] != job[0]]
                assert len(peers) == 15
                counts.append(job[10])
                for _ in range(2):
                    await transitions.heartbeat(owner, claim)
                    renewed = snapshot(db)
                    current = next(row for row in renewed[1] if str(row[0]) == run_id)
                    assert current[13] > job[13]
                    assert current[:13] == job[:13] and current[14:] == job[14:]
                    assert [row for row in renewed[1] if row[0] != job[0]] == peers
                    assert renewed[2:] == stored[2:] and renewed[0] == stored[0]
                    counts.append(current[10])
                    job = current
                captured = offline.verify_claim(claim)
                await transitions.publish(owner, claim, 1)
                result = offline.compile_manifest(captured)
                await transitions.publish(owner, claim, 2)
                await transitions.publish(owner, claim, 3, result)
            after = snapshot(db)
            assert after[4] == [(True, 16, 15 - index, 0, 1048576)]
            terminal = next(row for row in after[1] if str(row[0]) == run_id)
            assert terminal[1] == ("FAILED" if index else "SUCCEEDED")
            assert terminal[12:14] == (None, None)
    finally:
        assert await owner.dispose()
        assert owner.connection is not None and owner.connection.closed
    return counts


async def _admission(client, db, params, scenario):
    quota = []
    ids = []

    def check(unfinished):
        inputs, jobs, events, _, counters = snapshot(db)
        assert [str(row[0]) for row in inputs] == ids
        assert [row[2] for row in inputs] == list(range(1, len(ids) + 1))
        assert len(jobs) == len(set(ids)) == len(ids) and len(events) <= 2048
        assert sum(row[1] == "QUEUED" for row in jobs) == unfinished
        assert counters == [(True, len(ids), unfinished, 0, len(ids) * 65536)]
        quota.append(counters[0][1:])

    async def create():
        reply = await client.post(RUNS, json=_request(scenario))
        assert reply.status_code == 202
        run = reply.json()["run"]
        assert run["ordinal"] == len(ids) + 1 and run["state"] == "QUEUED"
        ids.append(run["id"])

    async def cancel(run_id):
        reply = await client.post(f"{RUNS}/{run_id}/cancel", json={})
        assert reply.status_code == 200 and reply.json()["run"]["state"] == "CANCELLED"

    for _ in range(15):
        await create()
    check(15)
    winner, queue, queue_peers = await _race(
        client, db, scenario, status=429, code="RUN_QUEUE_FULL"
    )
    ids.append(winner)
    check(16)
    beats = await _publish(db, params, ids[:2])
    for run_id in ids[2:]:
        await cancel(run_id)
    check(0)
    while len(ids) < 112:
        await create()
        await cancel(ids[-1])
    for _ in range(15):
        await create()
    check(15)
    winner, retained, retained_peers = await _race(
        client, db, scenario, status=409, code="RUN_RETENTION_FULL"
    )
    ids.append(winner)
    check(16)
    for run_id in ids[-16:]:
        await cancel(run_id)
    check(0)
    inputs, jobs, events, results, counters = snapshot(db)
    assert len(results) == 1 and str(results[0][0]) == ids[0]
    assert all(len(row[3]) <= 1024 and len(row[5]) <= 12288 for row in inputs)
    lengths = Counter(row[0] for row in events)
    sequences = Counter()
    for run_id, seq, raw in events:
        sequences[run_id] += 1
        assert seq == sequences[run_id] == json.loads(raw)["seq"]
        assert 1 <= seq <= 16 and len(raw) <= 512
    assert all(1 <= lengths[row[0]] == row[10] <= 16 for row in jobs)
    assert all(len(raw) <= 8192 for _, raw in results)
    for row in inputs[:2]:
        reply = await client.post(RUNS, json=json.loads(row[3]))
        assert reply.status_code == 200 and reply.json()["run"]["id"] == str(row[0])
    assert snapshot(db) == (inputs, jobs, events, results, counters)
    return {
        "quota": quota,
        "queue": queue,
        "retention": retained,
        "contenders": [queue_peers, retained_peers],
        "heartbeat_counts": beats,
        "terminal": dict(Counter(row[1] for row in jobs)),
        "events": len(events),
        "longest": max(lengths.values()),
    }


async def _run(app, data, scenario):
    params = h.connection_parameters(Path(data["socket"]))
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://localhost", trust_env=False
    ) as client:
        with psycopg.connect(**params, autocommit=True) as db:
            mode = data["case"].removeprefix("capacity-")
            if mode == "admission":
                proof = await _admission(client, db, params, scenario)
            elif mode in {"observe-close", "observe-rollback"}:
                from offline_custody_probe import observe_cleanup

                first = mode.removeprefix("observe-")
                proof = await observe_cleanup(client, db, _request(scenario), first)
            elif mode == "bounds":
                from offline_size_probe import bounds

                proof = await bounds(client, db, _request(scenario))
            else:
                from offline_custody_probe import saturate

                proof = await saturate(client, db, _request(scenario), mode)
        await _settle()
    await manager().shutdown()
    return proof


def exercise(data, result):
    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    app = create_app(state_path=Path(data["output"]) / "draft.json")
    client = TestClient(app, base_url="http://localhost", follow_redirects=False)
    with client:
        reply = client.post(
            "/api/v1/scenarios",
            json={"revision": 0, "definition": definition(register_targets(client))},
        )
        assert reply.status_code == 201
        scenario = maximum_version(client, reply.json()["scenario"])
        assert client.portal is not None
        result["capacity"] = client.portal.call(_run, app, data, scenario)
    result["drain"] = manager().drain_result
