"""A04: use a second connection to observe the same request on both sides of COMMIT."""

import asyncio
import hashlib
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from unittest.mock import patch
from uuid import uuid4

from lease_recovery_probe import snapshot
from scenario_producer import canonical, digest

from aiddos.api import scenario_store
from aiddos.runs import repository

RUNS = "/api/v1/offline-runs"


def maximum_version(client, first):
    # Keep the timestamp width fixed while sizing. The real S01 API appends and hashes v2.
    candidate = deepcopy(first)
    definition = candidate["definition"]
    definition["objective"] = ""
    room = 8192 - len(canonical(candidate))
    definition["objective"] = "😀" * (room // 4) + "a" * (room % 4)
    with patch.object(scenario_store, "timestamp", return_value=first["created_at"]):
        saved = client.put(
            "/api/v1/scenarios/" + first["id"], json={"revision": 1, "definition": definition}
        )
    assert saved.status_code == 200
    second = saved.json()["scenario"]
    assert second["version"] == 2 and second["digest"] == digest(second)
    assert len(canonical(second)) == 8192
    return second


def remove_fixture_source(registry, source):
    # Preserve the original file in this test's private directory, never delete it.
    retained = registry.with_suffix(".preserved")
    assert not retained.exists() and registry.is_file() and not registry.is_symlink()
    registry.rename(retained)
    if source == "corrupt":
        with registry.open("xb") as stream:
            stream.write(b"invalid registry")
    else:
        assert source == "missing"


def binding(db, request, scenario):
    stored = snapshot(db)
    inputs, jobs, events, results, quota = stored
    ((run_id, key, ordinal, raw, request_hash, captured, snapshot_hash),) = inputs
    assert str(key) == request["request_id"] and ordinal == 1
    assert raw == canonical(request) and request_hash == hashlib.sha256(raw).hexdigest()
    expected = {
        "schema_version": 1,
        "task": "offline_manifest_v1",
        "source_revision": 2,
        "scenario": scenario,
    }
    expected["digest"] = digest(expected)
    assert captured == canonical(expected) and snapshot_hash == expected["digest"]
    (job,) = jobs
    assert job[:4] == (run_id, "QUEUED", 0, 0) and job[10] == 1
    ((event_id, seq, event),) = events
    assert event_id == run_id and seq == 1 and json.loads(event)["type"] == "QUEUED"
    assert not results and quota == [(True, 1, 1, 0, 65536)]
    return str(run_id), stored


def recover(client, db, output, first, case):
    order, source = case.removeprefix("recovery-").rsplit("-", 1)
    assert order in ("read-first", "commit-first")
    scenario = maximum_version(client, first)
    request = {
        "request_id": str(uuid4()),
        "mode": "OFFLINE",
        "scenario_id": scenario["id"],
        "scenario_version": scenario["version"],
        "scenario_digest": scenario["digest"],
    }
    raw = canonical(request)
    path = RUNS + "/by-request/" + request["request_id"]
    peer = client.app.state.chat.scenarios
    assert peer.path == output / "draft.json.scenarios.json"
    initial = snapshot(db)
    assert initial == ([], [], [], [], [(True, 0, 0, 0, 0)])
    reached, release = threading.Event(), asyncio.Event()
    commit = repository.commit

    async def hold(op, *, mutation=False):
        if not mutation:
            return await commit(op)
        # The admission writes are real. Only the point at which the caller can read is held.
        if order == "commit-first":
            await commit(op, mutation=True)
        reached.set()
        await asyncio.wait_for(release.wait(), 1.5)
        if order == "read-first":
            await commit(op, mutation=True)

    def post():
        return client.post(RUNS, content=raw, headers={"Content-Type": "application/json"})

    early = None
    with patch.object(repository, "commit", hold), ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(post)
        try:
            assert reached.wait(3)
            remove_fixture_source(peer.path, source)
            lookup = client.get(path)
            if order == "read-first":
                assert lookup.status_code == 404 and lookup.json()["code"] == "RUN_NOT_FOUND"
                retry = post()
                assert retry.status_code == (404 if source == "missing" else 503)
                early = retry.json()["code"]
                assert snapshot(db) == initial
            else:
                assert lookup.status_code == 200
                _, committed = binding(db, request, scenario)
            assert not pending.done()
        finally:
            client.portal.call(release.set)
        # Keep the original acknowledgement for comparison, not as the recovery identity.
        original = pending.result(timeout=5)
    assert original.status_code == 202
    run_id, stored = binding(db, request, scenario)
    if order == "commit-first":
        assert committed == stored and lookup.content == original.content
    with patch.object(peer, "history", side_effect=AssertionError("reopened S01")) as history:
        by_request = client.get(path)
        replay = post()
        by_id = client.get(RUNS + "/" + run_id)
        conflict = client.post(RUNS, json={**request, "scenario_version": 1})
        history.assert_not_called()
    for response in (by_request, replay, by_id):
        assert response.status_code == 200 and response.content == original.content
    assert by_request.json()["run"]["id"] == run_id
    assert by_request.json()["snapshot"]["scenario"] == scenario
    assert conflict.status_code == 409 and conflict.json()["code"] == "RUN_IDEMPOTENCY_CONFLICT"
    assert snapshot(db) == stored
    return {
        "request_id": request["request_id"],
        "run_id": run_id,
        "first_lookup": lookup.status_code,
        "early_replay": early,
        "source_bytes": len(canonical(scenario)),
        "replay": replay.status_code,
        "conflict": conflict.status_code,
        "quota": stored[4][0][1:],
    }
