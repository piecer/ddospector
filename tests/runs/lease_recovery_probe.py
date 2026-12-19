"""M1-2: one interrupted supervised worker, real lease expiry, explicit recovery.

The stop is injected. No clock overrides, direct SQL writes, daemon or W2 faults.
The late publisher reconstructs the committed tuple in memory, not on disk.
"""

import asyncio
import hashlib
import json
import os
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from phase1_probe import ROOT, h, invoke_reconcile, save


@contextmanager
def supervised_child(output, label, argv, *, env=None, pass_fds=()):
    # Keep direct children in the harness-owned process group. A hard outer
    # timeout must reach every worker, even if the probe cannot run finally.
    with (
        (output / f"{label}.stdout").open("xb") as stdout,
        (output / f"{label}.stderr").open("xb") as stderr,
    ):
        process = subprocess.Popen(
            argv, cwd=ROOT, env=env or h.child_environment(output), pass_fds=pass_fds,
            stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
        )
        identity = None
        timed_out = False
        try:
            identity = h.identity_of(process.pid)
            group = os.getpgid(process.pid)
            assert group == os.getpid()
            save(output / f"{label}-started.json", {
                "identity": identity, "parent": os.getpid(), "group": group,
            })
            yield process
        except (subprocess.TimeoutExpired, TimeoutError):
            timed_out = True
            raise
        finally:
            # This Popen is the sole waiter. Do not let a failed observer or
            # a racing exit prevent us from reaping this exact child.
            if process.poll() is None:
                process.kill()
            code = process.wait(timeout=2)
            absent = not Path(f"/proc/{process.pid}").exists()
            save(output / f"{label}-exit.json", {
                "identity": identity, "code": code, "absent": absent, "timed_out": timed_out,
            })
            assert absent


def invoke(data, run_id, label):
    output = Path(data["output"])
    env = h.child_environment(output)
    env.update(DDOSPECTOR_RUN_DB_SOCKET=data["socket"], PYTHONPATH=str(ROOT / "src"))
    argv = [sys.executable, "-m", "ddospector.runs.worker", "--run-id", run_id]
    with supervised_child(output, label, argv, env=env) as process:
        return process.wait(timeout=12)


def interrupted_worker(data, run_id, signal):
    from aiddos.runs import transitions, worker

    publish = transitions.publish

    async def stop_before_completion(op, owned, step, result=None, **kwargs):
        if step != 3:
            return await publish(op, owned, step, result, **kwargs)
        assert str(owned["run_id"]) == run_id and result
        # The worker holds the lock through the parent's independent contention check.
        save(Path(data["output"]) / "interrupted.json", {
            "attempt": owned["attempt"], "generation": owned["generation"],
            "manifest_sha256": hashlib.sha256(result).hexdigest(),
        })
        signal.settimeout(22)
        signal.sendall(b"R")
        if signal.recv(1) != b"S":
            raise RuntimeError("interruption handshake lost")
        raise worker.Stopping()

    with patch.object(transitions, "publish", stop_before_completion):
        return asyncio.run(worker.run(run_id=run_id))


def enqueue(client, scenario):
    response = client.post("/api/v1/offline-runs", json={
        "request_id": str(uuid4()), "mode": "OFFLINE", "scenario_id": scenario["id"],
        "scenario_version": scenario["version"], "scenario_digest": scenario["digest"],
    })
    assert response.status_code == 202
    return response.json()["run"]["id"]


def snapshot(db):
    # Compare all persisted bytes and accounting, without logging the private tuple.
    with db.transaction():
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        return (
            db.execute("SELECT * FROM aiddos_runs_v1.inputs ORDER BY ordinal").fetchall(),
            db.execute("SELECT * FROM aiddos_runs_v1.jobs ORDER BY run_id").fetchall(),
            db.execute("SELECT * FROM aiddos_runs_v1.events ORDER BY run_id,seq").fetchall(),
            db.execute("SELECT * FROM aiddos_runs_v1.results ORDER BY run_id").fetchall(),
            db.execute("SELECT * FROM aiddos_runs_v1.quota").fetchall(),
        )


def remaining(db, run_id):
    return float(db.execute(
        "SELECT extract(epoch FROM lease_until-clock_timestamp()) "
        "FROM aiddos_runs_v1.jobs WHERE run_id=%s", (run_id,),
    ).fetchone()[0])


async def late_writes(db, params, claim, result):
    import psycopg

    from aiddos.runs import transitions
    from aiddos.runs.worker_connection import ConnectionOwner

    owner = ConnectionOwner()
    owner.compute = asyncio.to_thread
    fenced = []
    try:
        await owner.acquire(psycopg, params)
        for name, submit in (
            ("heartbeat", lambda: transitions.heartbeat(owner, claim)),
            ("completion", lambda: transitions.publish(owner, claim, 3, result)),
        ):
            before = snapshot(db)
            try:
                await submit()
            except transitions.StaleClaim:
                fenced.append(name)
            else:
                raise AssertionError(f"stale {name} was accepted")
            finally:
                await owner.rollback()
            assert before == snapshot(db), name
    finally:
        closed = await owner.dispose()
        assert closed
    return fenced


def interrupt(data, config, db, old):
    from aiddos.runs import offline

    out = Path(data["output"])
    parent, child = socket.socketpair()
    with parent, child:
        parent.settimeout(10)
        argv = [sys.executable, __file__, str(config), old, str(child.fileno())]
        with supervised_child(out, "interrupted", argv, pass_fds=(child.fileno(),)) as process:
            child.close()
            if parent.recv(1) != b"R":
                raise RuntimeError("supervised worker did not reach publication")
            code, lock = invoke_reconcile(data, "inspect", "--run-id", old)
            assert code == 75 and lock["status"] == "BUSY"
            contender = invoke(data, old, "contender")
            assert contender == 78 and process.poll() is None
            parent.sendall(b"S")
            interrupted = process.wait(timeout=5)
            assert interrupted == 130
    stop = json.loads((out / "interrupted.json").read_text())
    exits = {"contender": contender, "interrupted": interrupted}
    attempt, generation, token, raw = db.execute(
        "SELECT j.attempt,j.generation,j.owner_token,i.snapshot FROM aiddos_runs_v1.jobs j "
        "JOIN aiddos_runs_v1.inputs i USING(run_id) WHERE j.run_id=%s AND j.state='RUNNING' "
        "AND j.step=2 AND j.event_count=4", (old,),
    ).fetchone()
    assert (attempt, generation) == (stop["attempt"], stop["generation"]) == (1, 1)
    assert token is not None
    claim = dict(
        run_id=old, attempt=attempt, generation=generation, owner_token=token, snapshot=raw,
    )
    result = offline.compile_manifest(offline.verify(raw))
    assert hashlib.sha256(result).hexdigest() == stop["manifest_sha256"]

    return claim, result, exits, lock["status"]


def exercise(data, config, client, db, params, old, new):
    out = Path(data["output"])
    prefix = "/api/v1/offline-runs/"
    staged = snapshot(db)
    claim, result, exits, lock_status = interrupt(data, config, db, old)
    generation = claim["generation"]

    def inspect():
        code, view = invoke_reconcile(data, "inspect", "--run-id", old)
        assert code == 0 and view["status"] == "INSPECTED" and view["run_id"] == old
        assert view["state"] == "RUNNING" and view["generation"] == generation
        return view

    def reconcile(view, expected):
        code, receipt = invoke_reconcile(
            data, "reconcile", "--run-id", old, "--expected-state", view["state"],
            "--expected-generation", str(view["generation"]),
        )
        assert code == (0 if expected == "RECONCILED" else 69)
        assert receipt["run_id"] == old and receipt["status"] == expected
        return receipt

    active = snapshot(db)
    assert active[0] == staged[0] and not active[3] and active[4] == [(True, 2, 2, 1, 131072)]
    view = inspect()
    assert view["eligible_action"] is None
    early = reconcile(view, "NOT_ELIGIBLE")
    # Isolate each fence while state, step, lease and the other fields are valid.
    mismatches = {"attempt": claim["attempt"] + 1, "generation": generation + 1,
                  "owner_token": uuid4()}
    stale_tuple = {
        key: asyncio.run(late_writes(db, params, {**claim, key: bad}, result))
        for key, bad in mismatches.items()
    }
    assert snapshot(db) == active
    before = remaining(db, old)
    assert 0 < before <= 10
    time.sleep(before + 0.05)
    after = remaining(db, old)
    assert after <= 0
    expired = inspect()
    assert expired == {**view, "eligible_action": "REQUEUED"}
    exits["unresolved"] = invoke(data, new, "unresolved")
    assert exits["unresolved"] == 69
    first = asyncio.run(late_writes(db, params, claim, result))
    wrong_state = reconcile({**expired, "state": "QUEUED"}, "CONFLICT")
    assert snapshot(db) == active
    wrong = reconcile({**expired, "generation": generation + 1}, "CONFLICT")
    assert snapshot(db) == active

    event = reconcile(expired, "RECONCILED")["event"]
    assert event["reason"] == "LEASE_EXPIRED" and event["generation"] == generation + 1
    recovered = snapshot(db)
    assert recovered[4] == [(True, 2, 2, 0, 131072)] and not recovered[3]
    # A one-Run CAS must leave every byte of the sibling unchanged.
    for index in (1, 2):
        assert [r for r in recovered[index] if str(r[0]) == new] == [
            r for r in staged[index] if str(r[0]) == new
        ]
    repeat = reconcile(expired, "CONFLICT")
    exits["requeued"] = invoke(data, old, "requeued")
    assert exits["requeued"] == 69 and snapshot(db) == recovered
    old_detail = client.get(prefix + old)
    assert old_detail.status_code == 200 and old_detail.json()["run"]["state"] == "QUEUED"
    assert old_detail.json()["run"]["attempt"] == 1 and old_detail.json()["result"] is None

    exits["new_run"] = invoke(data, new, "new_run")
    assert exits["new_run"] == 0
    final = snapshot(db)
    assert final[0] == staged[0]
    for index in (1, 2):
        assert [r for r in final[index] if str(r[0]) == old] == [
            r for r in recovered[index] if str(r[0]) == old
        ]
    exits["repeat"] = invoke(data, new, "repeat")
    assert exits["repeat"] == 69 and snapshot(db) == final
    last = asyncio.run(late_writes(db, params, claim, result))
    assert client.get(prefix + old).content == old_detail.content
    detail = client.get(prefix + new)
    assert detail.status_code == 200 and detail.json()["run"]["state"] == "SUCCEEDED"
    assert detail.json()["run"]["attempt"] == 1
    ((run_id, stored),) = final[3]
    assert str(run_id) == new and json.loads(stored) == detail.json()["result"]
    assert detail.json()["result"]["defense_verdict"] is None
    original = [json.loads(raw) for rid, _, raw in final[2] if str(rid) == old]
    assert original[-1] == event
    save(out / "result.json", {
        "lock_status": lock_status,
        "previous_attempt_refused": "INTERRUPTED_AFTER_COMPILE",
        "operator_reconcile": {
            "active": early["status"], "wrong_state": wrong_state["status"],
            "wrong_generation": wrong["status"], "event": event["type"], "repeat": repeat["status"],
        },
        "stale_tuple": stale_tuple,
        "worker_exits": exits, "remaining_before": before, "remaining_after": after,
        "expired": first, "after_success": last, "old_events": [e["type"] for e in original],
        "new_events": [json.loads(raw)["type"] for rid, _, raw in final[2] if str(rid) == new],
        "final_quota": final[4][0][1:],
    })


def main(config):
    data = json.loads(config.read_text())
    assert data["root"] == str(ROOT) and h.identity_of(data["owner"]["pid"]) == data["owner"]
    assert all(hashlib.sha256((ROOT / p).read_bytes()).hexdigest() == digest
               for p, digest in data["source"].items())
    os.environ["DDOSPECTOR_RUN_DB_SOCKET"] = data["socket"]
    os.environ["DDOSPECTOR_UI_STATE_PATH"] = str(Path(data["output"]) / "draft.json")
    if len(sys.argv) == 4:
        with socket.socket(fileno=int(sys.argv[3])) as channel:
            return interrupted_worker(data, sys.argv[2], channel)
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
        scenario = response.json()["scenario"]
        old, new = enqueue(client, scenario), enqueue(client, scenario)
        assert old != new
        with psycopg.connect(**params, autocommit=True) as db:
            exercise(data, config, client, db, params, old, new)


def timeout_control(output):
    # No DB or worker here. Both children remain blocked on the parent's socket
    # until the inner wait times out and both supervision scopes unwind.
    parent, child = socket.socketpair()
    with parent, child:
        fds = (child.fileno(),)
        argv = [sys.executable, "-I", "-S", "-c", "import os, sys; os.read(int(sys.argv[1]), 1)",
                str(child.fileno())]
        try:
            with (
                supervised_child(output, "interrupted", argv, pass_fds=fds) as first,
                supervised_child(output, "contender", argv, pass_fds=fds) as second,
            ):
                child.close()
                assert first.poll() is None and parent.fileno() >= 0
                second.wait(timeout=0.1)
        except subprocess.TimeoutExpired:
            return
        raise AssertionError("contender did not remain blocked")


if __name__ == "__main__":
    if sys.argv[1] == "--timeout-control":
        timeout_control(Path(sys.argv[2]))
    else:
        raise SystemExit(main(Path(sys.argv[1])))
