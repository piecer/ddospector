"""Supervised OFFLINE cancellation/publication probe inside the owned PG harness."""
import asyncio
import hashlib
import json
import os
import socket
import sys
import time
from pathlib import Path
from unittest.mock import patch

from lease_recovery_probe import enqueue, remaining, snapshot, supervised_child
from phase1_probe import ROOT, h, invoke_reconcile, save


def receive_pid(channel):
    raw = channel.recv(4, socket.MSG_WAITALL)
    assert len(raw) == 4
    pid = int.from_bytes(raw)
    assert pid > 0
    return pid


async def witness(op, waiter, side, out):
    # The loser must actually be blocked by this backend, not just scheduled.
    holder = op.connection.info.backend_pid
    assert waiter != holder
    end = time.monotonic() + 0.45  # inside the existing 500 ms SQL lock timeout
    while time.monotonic() < end:
        rows = await op.execute("SELECT pg_blocking_pids(%s)", (waiter,))
        if holder in rows[0][0]:
            save(out / "lock.json", {"holder": holder, "waiter": waiter, "side": side})
            return
        await asyncio.sleep(0.002)
    raise AssertionError("no matching PostgreSQL lock wait")


async def finish_mutation(op, native, out, side, fault):
    """Change only the driver's outcome; never synthesize stored rows or API status."""
    import psycopg

    # One file per actual mutation. A second attempt in this exercise must fail.
    marker = out / f"{side}.commit"
    marker.touch(exist_ok=False)
    if fault == "normal":
        return await native(op, mutation=True)
    if fault == "before":
        assert not op.commit_issued
        marker.write_text(fault)
        raise psycopg.OperationalError("injected before commit admission")

    call = op.call

    async def inject(factory, *, commit):
        assert commit

        async def interrupted():
            assert op.commit_issued
            if fault in {"lost", "08007", "40003"}:
                await factory()  # PostgreSQL committed; the caller does not see the ACK.
            else:
                assert fault == "drop"
                # Simulate a driver losing its connection without sending COMMIT.
                await op.connection.close()
                assert op.connection.closed
            marker.write_text(fault)
            if fault in {"08007", "40003"}:
                raise psycopg.errors.lookup(fault)("injected after native commit")
            raise psycopg.OperationalError("injected at commit boundary")

        return await call(interrupted, commit=commit)

    with patch.object(op, "call", inject):
        await native(op, mutation=True)
    raise AssertionError("commit fault did not fire")


def worker_main(run_id, channel, out):
    from aiddos.runs import transitions, worker

    first, _, worker_fault = out.name.split("-")
    publish, commit = transitions.publish, transitions.commit
    api_pid = None

    async def rendezvous(op, owned, step, result=None, **kwargs):
        nonlocal api_pid
        if step == 3:
            assert str(owned["run_id"]) == run_id
            channel.sendall(op.connection.info.backend_pid.to_bytes(4))
            api_pid = receive_pid(channel)
        return await publish(op, owned, step, result, **kwargs)

    async def finish(op, *, mutation=False):
        if op.phase == "COMPLETE" and mutation:
            if first == "worker":
                channel.sendall(b"L")
                await witness(op, api_pid, "worker", out)
            return await finish_mutation(op, commit, out, "worker", worker_fault)
        return await commit(op, mutation=mutation)

    with (
        patch.object(transitions, "publish", rendezvous),
        patch.object(transitions, "commit", finish),
    ):
        return asyncio.run(worker.run(run_id=run_id))


def race(config, out, client, run_id, path):
    from aiddos.runs import cancellation

    first, api_fault, _ = out.name.split("-")
    commit = cancellation.commit
    parent, child = socket.socketpair()
    with parent, child:
        parent.settimeout(10)
        argv = [sys.executable, __file__, str(config), run_id, str(child.fileno())]
        with supervised_child(out, "worker", argv, pass_fds=(child.fileno(),)) as proc:
            child.close()
            worker_pid = receive_pid(parent)
            preflight = True

            async def cancel_commit(op, *, mutation=False):
                nonlocal preflight
                api_pid = op.connection.info.backend_pid
                if preflight:
                    preflight = False
                    assert not mutation
                    await commit(op)
                    if first == "worker":
                        # Hold the API between preflight and its arbitration read.
                        parent.sendall(api_pid.to_bytes(4))
                        if parent.recv(1) != b"L":
                            raise RuntimeError("worker did not reach the terminal commit")
                    return
                if not mutation:
                    return await commit(op)
                if first == "cancel":
                    parent.sendall(api_pid.to_bytes(4))
                    await witness(op, worker_pid, "cancel", out)
                return await finish_mutation(op, commit, out, "cancel", api_fault)

            with patch.object(cancellation, "commit", cancel_commit):
                response = client.post(path + "/cancel", json={})
            code = proc.wait(timeout=10)
    return response, code


def readback(db, client, path, original, pending=False):
    """Read with fresh API operations and an independent SQL snapshot before any retry."""
    from aiddos.api.scenarios import canonical

    inputs, jobs, events, results, quota = snapshot(db)
    assert inputs == original and len(inputs) == len(jobs) == 1
    run_id, request_id = inputs[0][:2]
    detail = client.get(path)
    by_request = client.get(f"/api/v1/offline-runs/by-request/{request_id}")
    assert detail.status_code == by_request.status_code == 200
    assert detail.content == by_request.content
    value = detail.json()
    run = value["run"]
    assert run["id"] == str(run_id) and run["request_id"] == str(request_id)
    assert run["mode"] == "OFFLINE" and run["attempt"] == 1
    assert canonical(value["snapshot"]) == inputs[0][5]
    page = client.get(path + "/events")
    assert page.status_code == 200
    body = page.json()
    assert body["run_id"] == str(run_id) and body["next_after"] is None
    assert body["total"] == run["event_count"] == len(events)
    assert [(run_id, i, canonical(e)) for i, e in enumerate(body["items"], 1)] == events
    assert events[-1][0] == run_id and body["items"][-1]["state"] == run["state"]
    assert jobs[0][:4] == (run_id, run["state"], 1, 1 if pending else 2)
    assert quota == [(True, 1, int(pending), int(pending), 65536)]
    if run["state"] == "SUCCEEDED":
        assert results == [(run_id, canonical(value["result"]))]
        assert value["result"]["defense_verdict"] is None
    else:
        assert value["result"] is None and not results
    assert snapshot(db) == (inputs, jobs, events, results, quota)
    return detail, body["items"], len(results), quota[0][1:]


def resolve_pending(data, client, db, run_id, path, detail):
    # The worker has exited. No owner is allowed to finish this cancel until expiry.
    agreed = snapshot(db)
    assert agreed[4] == [(True, 1, 1, 1, 65536)]
    duplicate = client.post(path + "/cancel", json={})
    assert duplicate.status_code == 202 and duplicate.content == detail.content
    code, view = invoke_reconcile(data, "inspect", "--run-id", run_id)
    assert code == 0 and view["run_id"] == run_id and view["eligible_action"] is None
    assert view["state"] == "CANCEL_REQUESTED" and view["generation"] == 1
    args = ("reconcile", "--run-id", run_id, "--expected-state", view["state"],
            "--expected-generation", str(view["generation"]))
    code, early = invoke_reconcile(data, *args)
    assert code == 69 and early == {
        "schema_version": 1, "status": "NOT_ELIGIBLE", "run_id": run_id,
        "state": view["state"], "generation": view["generation"],
    }
    assert agreed == snapshot(db)
    wait = remaining(db, run_id)
    assert 0 < wait <= 10
    time.sleep(wait + 0.05)
    assert remaining(db, run_id) <= 0
    code, expired = invoke_reconcile(data, "inspect", "--run-id", run_id)
    assert code == 0 and expired == {**view, "eligible_action": "CANCELLED"}
    assert agreed == snapshot(db)
    code, receipt = invoke_reconcile(data, *args)
    assert code == 0 and receipt["run_id"] == run_id and receipt["status"] == "RECONCILED"
    assert receipt["event"]["reason"] == "LEASE_REVOKED"
    after = snapshot(db)
    code, duplicate = invoke_reconcile(data, *args)
    assert code == 69 and duplicate["status"] == "CONFLICT" and snapshot(db) == after
    return receipt["event"]


def exercise(data, config, out, client, db, run_id):
    path = f"/api/v1/offline-runs/{run_id}"
    original = snapshot(db)[0]
    response, code = race(config, out, client, run_id, path)
    lock = json.loads((out / "lock.json").read_text())
    assert lock["holder"] != lock["waiter"]
    # libpq may emit its exact warning before the one canonical worker diagnostic.
    with (out / "worker.stderr").open("rb") as stream:
        raw = stream.read(4097)
    assert len(raw) <= 4096
    while raw.startswith(h.WARNING):
        raw = raw[len(h.WARNING):]
    error = None
    if code == 75:
        diag = h.closed_json(raw, 512)
        assert diag == {
            "schema_version": 1, "kind": "worker_repository_failure", "phase": "COMPLETE",
            "primary": "COMMIT_UNCERTAIN", "rollback": "NOT_NEEDED", "close": "CLOSED",
            "work": "QUIESCENT", "outcome": "EXIT75",
        }
        error = diag["primary"]
    else:
        assert not raw

    pending = out.name.endswith("-drop")
    detail, events, results, quota = readback(db, client, path, original, pending)
    first_read = detail.json()["run"]["state"]
    if response.status_code == 202:
        intent = response.json()
        assert intent["run"]["id"] == run_id and intent["run"]["state"] == "CANCEL_REQUESTED"
        assert intent["run"]["event_count"] == 5 and intent["result"] is None
        assert intent["run"]["cancel_requested_at"] == detail.json()["run"]["cancel_requested_at"]
    elif response.status_code == 200:
        assert response.content == detail.content
    else:
        assert response.status_code == 503
    if pending:
        assert first_read == "CANCEL_REQUESTED" and detail.content == response.content
        reconciled = resolve_pending(data, client, db, run_id, path, detail)
        detail, events, results, quota = readback(db, client, path, original)
        assert reconciled == events[-1]

    # Repeating a terminal cancel must preserve every row, even after a lost ACK.
    final = snapshot(db)
    duplicate = client.post(path + "/cancel", json={})
    assert duplicate.status_code == 200 and duplicate.content == detail.content
    assert snapshot(db) == final
    save(out / "result.json", {
        "blocked_by": lock["side"], "http_status": response.status_code,
        "api_code": response.json().get("code"), "worker_exit": code, "worker_error": error,
        "faults": {p.stem: p.read_text() for p in out.glob("*.commit") if p.stat().st_size},
        "first_read": first_read, "terminal": detail.json()["run"]["state"],
        "events": [e["type"] for e in events], "reason": events[-1]["reason"],
        "results": results, "quota": quota,
    })


def main(config):
    data = json.loads(config.read_text())
    assert data["root"] == str(ROOT) and h.identity_of(data["owner"]["pid"]) == data["owner"]
    assert all(hashlib.sha256((ROOT / p).read_bytes()).hexdigest() == digest
               for p, digest in data["source"].items())
    out = Path(data["output"])
    os.environ["DDOSPECTOR_RUN_DB_SOCKET"] = data["socket"]
    os.environ["DDOSPECTOR_UI_STATE_PATH"] = str(out / "draft.json")
    if len(sys.argv) == 4:
        with socket.socket(fileno=int(sys.argv[3])) as channel:
            channel.settimeout(10)
            return worker_main(sys.argv[2], channel, out)
    assert len(sys.argv) == 2

    import psycopg
    from fastapi.testclient import TestClient
    from scenario_producer import definition, register_targets

    from aiddos.api.app import create_app
    from aiddos.runs.migrate import migrate

    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    params = h.connection_parameters(Path(data["socket"]))
    with TestClient(create_app(), base_url="http://localhost") as client:
        response = client.post("/api/v1/scenarios", json={
            "revision": 0, "definition": definition(register_targets(client)),
        })
        assert response.status_code == 201
        run_id = enqueue(client, response.json()["scenario"])
        with psycopg.connect(**params, autocommit=True) as db:
            exercise(data, config, out, client, db, run_id)


if __name__ == "__main__":
    raise SystemExit(main(Path(sys.argv[1])))