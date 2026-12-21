"""A03 positive control: append after capture and run from the frozen PostgreSQL input."""

import asyncio
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from lease_recovery_probe import supervised_child
from phase1_probe import ROOT, h
from scenario_producer import canonical

from aiddos.api import scenario_persistence as persistence
from aiddos.runs.lifetime import Operation

ROUTE = "/api/v1/offline-runs"


def _append(client, db, request, seed):
    captured = threading.Event()
    release = asyncio.Event()
    native = Operation.capture

    async def hold(op, peer, value):
        snapshot = await native(op, peer, value)
        assert value == request and snapshot == seed["snapshot"]
        assert op.transaction is None and not op.commit_issued
        captured.set()
        await asyncio.wait_for(release.wait(), 3)
        return snapshot

    first = seed["snapshot"]["scenario"]
    definition = first["definition"]
    changed = {**definition["success_criteria"], "minimum_delivery_pct": 95}
    assert changed != definition["success_criteria"]
    path = "/api/v1/scenarios/" + first["id"]
    with patch.object(Operation, "capture", hold), ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(client.post, ROUTE, json=request)
        try:
            assert captured.wait(3)
            appended = client.put(
                path,
                json={"revision": 1, "definition": {**definition, "success_criteria": changed}},
            )
            assert appended.status_code == 200
            second = appended.json()["scenario"]
            assert second["version"] == 2 and second["definition"]["success_criteria"] == changed
            assert client.get(path).json()["versions"] == [first, second]
            assert not pending.done()
            existing = db.execute(
                "SELECT run_id FROM aiddos_runs_v1.inputs WHERE request_id=%s",
                (request["request_id"],),
            ).fetchone()
            assert existing is None
        finally:
            client.portal.call(release.set)
        response = pending.result(timeout=5)
    assert response.status_code == 202
    queued = response.json()
    assert queued["run"]["state"] == "QUEUED"
    assert queued["run"]["request_id"] == request["request_id"]
    return queued, second


def _change_source(client, peer, second, condition):
    # Only this probe's freshly created registry. Preserve the revision-2 bytes.
    path = "/api/v1/scenarios/" + second["id"]
    if condition == "quarantined":
        # Fail after PREPARED, before replacement. The registry is still readable.
        update = {"revision": 2, "definition": second["definition"]}
        with patch.object(persistence, "write_candidate", side_effect=OSError) as fault:
            failed = client.put(path, json=update)
            fault.assert_called_once()
        assert failed.status_code == 503 and failed.json()["code"] == "SCENARIO_STATE_UNAVAILABLE"
        assert peer.coordinator.blocked and client.get(path).json()["versions"][-1] == second
        assert client.put(path, json=update).status_code == 503
    else:
        preserved = peer.path.with_suffix(".preserved")
        assert not preserved.exists()
        peer.path.rename(preserved)
        if condition == "corrupt":
            with peer.path.open("xb") as stream:
                stream.write(b"not a registry")
            expected = 503, "SCENARIO_STATE_CORRUPT"
        else:
            assert condition == "missing"
            expected = 404, "SCENARIO_NOT_FOUND"
        read = client.get(path)
        assert (read.status_code, read.json()["code"]) == expected


def _source_state(peer):
    # Include the draft, retained copy, recovery receipt and pending directory.
    files = {}
    for path in peer.path.parent.glob("draft.json*"):
        info = path.lstat()
        content = sorted(p.name for p in path.iterdir()) if path.is_dir() else path.read_bytes()
        files[path.name] = info.st_ino, info.st_mtime_ns, content
    return files, peer.coordinator.blocked, peer.coordinator.known, peer.coordinator.ticket


def append_after_capture(client, db, value, seed, condition, handoff):
    request = {**value, "request_id": str(uuid4())}
    queued, second = _append(client, db, request, seed)
    run_id = queued["run"]["id"]
    assert run_id != seed["run"]["id"]
    expected = canonical(request), canonical(queued["snapshot"])
    query = "SELECT request,snapshot FROM aiddos_runs_v1.inputs WHERE run_id=%s"
    assert db.execute(query, (run_id,)).fetchone() == expected

    output = Path(handoff["output"])
    peer = client.app.state.chat.scenarios
    assert peer.path == output / "draft.json.scenarios.json"
    _change_source(client, peer, second, condition)
    before = _source_state(peer)
    env = h.child_environment(output)
    env.update(
        DDOSPECTOR_RUN_DB_SOCKET=handoff["socket"],
        DDOSPECTOR_UI_STATE_PATH=str(output / "draft.json"),
        PYTHONPATH=str(ROOT / "src"),
    )
    argv = [sys.executable, "-m", "ddospector.runs.worker", "--run-id", run_id]
    with supervised_child(output, "selected", argv, env=env) as process:
        assert process.wait(timeout=12) == 0
    assert _source_state(peer) == before
    detail = client.get(f"{ROUTE}/{run_id}")
    final = detail.json()
    assert detail.status_code == 200 and final["run"]["id"] == run_id
    lookup = client.get(f"{ROUTE}/by-request/{request['request_id']}")
    sibling = client.get(f"{ROUTE}/{seed['run']['id']}")
    assert lookup.status_code == 200 and lookup.content == detail.content
    assert sibling.status_code == 200 and sibling.json() == seed
    assert final["result"]["snapshot_digest"] == queued["snapshot"]["digest"]
    criteria = queued["snapshot"]["scenario"]["definition"]["success_criteria"]
    assert final["result"]["success_criteria"] == criteria
    assert db.execute(query, (run_id,)).fetchone() == expected
    assert db.execute(
        "SELECT result FROM aiddos_runs_v1.results WHERE run_id=%s", (run_id,)
    ).fetchall() == [(canonical(final["result"]),)]
    assert _source_state(peer) == before
    return {
        "condition": condition,
        "appended": second,
        "queued": queued,
        "final": final,
    }
