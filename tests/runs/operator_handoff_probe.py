"""Real loopback HTTP → operator CLI → fresh supervised Run → restarted API."""

import asyncio
import hashlib
import json
import os
import signal
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from lease_recovery_probe import interrupt, invoke, remaining, snapshot, supervised_child
from phase1_probe import ROOT, h, save

from tests.api.scenario_producer import canonical, definition, register_targets
from tools.phase1_local import reserve_port
from tools.s02_web_probe import identity, owned_listener

RUNS = "/api/v1/offline-runs"
STEPS = ["QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED"]


def environment(data):
    out = Path(data["output"])
    return {
        **h.child_environment(out), "PYTHONPATH": str(ROOT / "src"),
        "DDOSPECTOR_RUN_DB_SOCKET": data["socket"],
        "DDOSPECTOR_UI_STATE_PATH": str(out / "draft.json"),
    }


@contextmanager
def private_listener():
    listener = reserve_port(0)
    port = listener.getsockname()[1]
    try:
        with listener:
            assert port not in (5173, 5180)
            yield listener, port
    finally:
        # Also prove release when startup or an in-flight assertion fails.
        with reserve_port(port):
            pass


@contextmanager
def server(data, label):
    import httpx2

    out = Path(data["output"])
    # Retain our descriptor until shutdown so no other server can take the port.
    with private_listener() as (listener, port):
        fd = listener.fileno()
        inode = os.fstat(fd).st_ino
        argv = [sys.executable, "-m", "uvicorn", "ddospector.api.app:app", "--fd", str(fd),
                "--workers", "1", "--no-proxy-headers", "--no-access-log"]
        with supervised_child(out, label, argv, env=environment(data), pass_fds=(fd,)) as child:
            start = identity(child.pid)
            deadline = time.monotonic() + 5
            log = out / f"{label}.stderr"
            while time.monotonic() < deadline:
                assert start and child.poll() is None
                announced = b"Application startup complete." in log.read_bytes()
                if announced and owned_listener(child.pid, port, start, inode):
                    break
                time.sleep(0.03)
            else:
                raise TimeoutError("owned API startup")
            save(out / f"{label}-binding.json", {
                "pid": child.pid, "start": start, "inode": inode, "port": port,
            })
            with httpx2.Client(base_url=f"http://127.0.0.1:{port}", timeout=2,
                               follow_redirects=False, trust_env=False) as client:
                assert client.get("/api/v1/health").status_code == 200
                yield client
            assert child.poll() is None and owned_listener(child.pid, port, start, inode)
            child.terminate()
            assert child.wait(timeout=5) == -signal.SIGTERM


def operator(data, label, *arguments):
    out = Path(data["output"])
    argv = [sys.executable, "-m", "ddospector.runs.reconcile", *arguments]
    with supervised_child(out, label, argv, env=environment(data)) as process:
        code = process.wait(timeout=8)
    assert not (out / f"{label}.stderr").read_bytes()
    raw = (out / f"{label}.stdout").read_bytes()
    receipt = h.closed_json(raw, 1024)
    assert raw == canonical(receipt) + b"\n"
    return code, receipt


def submit(client, scenario, ordinal):
    request_id = str(uuid4())
    response = client.post(RUNS, json={
        "request_id": request_id, "mode": "OFFLINE", "scenario_id": scenario["id"],
        "scenario_version": scenario["version"], "scenario_digest": scenario["digest"],
    })
    assert response.status_code == 202
    run = response.json()["run"]
    assert run["request_id"] == request_id and run["ordinal"] == ordinal
    assert run["state"] == "QUEUED" and run["attempt"] == run["generation"] == 0
    lookup = client.get(f"{RUNS}/by-request/{request_id}")
    assert lookup.status_code == 200 and lookup.content == response.content
    return run["id"]


def selected(rows, run_id):
    return [row for row in rows if str(row[0]) == run_id]


def history(stored, run_id):
    return tuple(selected(rows, run_id) for rows in stored[:4])


def timestamp(value):
    return value.isoformat(timespec="microseconds").replace("+00:00", "Z")


def observe(client, stored, run_id):
    """Compare both HTTP detail paths, the complete event journal and stored bytes."""
    (source,), (job,), events, results = history(stored, run_id)
    path = f"{RUNS}/{run_id}"
    detail = client.get(path)
    lookup = client.get(f"{RUNS}/by-request/{source[1]}")
    page = client.get(path + "/events")
    assert detail.status_code == lookup.status_code == page.status_code == 200
    assert detail.content == lookup.content and len(detail.content) <= 32768
    value, body = detail.json(), page.json()
    run = value["run"]
    assert run["id"] == run_id and run["request_id"] == str(source[1])
    assert run["ordinal"] == source[2] and canonical(value["snapshot"]) == source[5]
    assert (run["state"], run["attempt"], run["generation"]) == job[1:4]
    assert run["updated_at"] == timestamp(job[6]) and run["deadline_at"] == timestamp(job[8])
    assert run["finished_at"] == (timestamp(job[7]) if job[7] else None)
    assert body["run_id"] == run_id and body["next_after"] is None and len(page.content) <= 16384
    assert body["total"] == run["event_count"] == job[10] == len(events)
    assert [(job[0], i, canonical(e)) for i, e in enumerate(body["items"], 1)] == events
    if run["state"] == "SUCCEEDED":
        assert results == [(job[0], canonical(value["result"]))]
        assert value["result"]["defense_verdict"] is None
    else:
        assert value["result"] is None and not results
    return detail.content, page.content


def recover(data, client, db, old, witness, state):
    active = snapshot(db)
    (_,), (job,), prefix, results = history(active, old)
    pending = state == "CANCEL_REQUESTED"
    assert job[1:4] == (state, 1, 1) and job[12] and job[13] and not results
    assert active[4] == [(True, 2, 2, 1, 131072)]
    assert [json.loads(e[2])["type"] for e in prefix] == STEPS + ([state] if pending else [])
    detail, _ = observe(client, active, old)
    expected = {
        "schema_version": 1, "status": "INSPECTED", "run_id": old, "state": state,
        "attempt": 1, "generation": 1, "lease_until": timestamp(job[13]),
        "deadline_at": timestamp(job[8]), "eligible_action": None,
    }
    args = ("inspect", "--run-id", old)
    code, live = operator(data, "live", *args)
    assert code == 0 and canonical(live) == canonical(expected)
    assert snapshot(db) == active
    wait = remaining(db, old)
    assert 0 < wait <= 10
    time.sleep(wait + 0.05)
    assert remaining(db, old) <= 0
    # Even an expired lease blocks a supervised claim until explicit reconciliation.
    assert invoke(data, witness, "blocked") == 69 and snapshot(db) == active
    assert client.get(f"{RUNS}/{old}").content == detail
    code, view = operator(data, "expired", *args)
    action = "CANCELLED" if pending else "REQUEUED"
    assert code == 0 and canonical(view) == canonical({**expected, "eligible_action": action})
    assert snapshot(db) == active
    cas = ("reconcile", "--run-id", view["run_id"], "--expected-state", view["state"],
           "--expected-generation", str(view["generation"]))
    code, receipt = operator(data, "handoff", *cas)
    assert code == 0
    recovered = snapshot(db)
    target = "CANCELLED" if pending else "QUEUED"
    (row,) = selected(recovered[1], old)
    assert row[1:4] == (target, 1, 2) and row[12:14] == (None, None)
    assert row[7] == (row[6] if pending else None) and row[6] >= job[13]
    assert row[4:6] == job[4:6] and row[8:10] == job[8:10]
    event = {
        "seq": len(prefix) + 1, "type": action, "state": target, "at": timestamp(row[6]),
        "attempt": 1, "generation": 2, "reason": "LEASE_REVOKED" if pending else "LEASE_EXPIRED",
    }
    assert canonical(receipt) == canonical({
        "schema_version": 1, "status": "RECONCILED", "run_id": old, "event": event,
    })
    assert selected(recovered[2], old) == [*prefix, (row[0], event["seq"], canonical(event))]
    assert recovered[0] == active[0] and not recovered[3]
    assert recovered[4] == [(True, 2, 2 - pending, 0, 131072)]
    assert history(recovered, witness) == history(active, witness)
    observe(client, recovered, old)
    assert snapshot(db) == recovered
    code, stale = operator(data, "stale", *cas)
    assert code == 69 and canonical(stale) == canonical({
        "schema_version": 1, "status": "CONFLICT", "run_id": old, "state": target, "generation": 2,
    })
    assert snapshot(db) == recovered
    return recovered, view, event


def all_reads(client, db, stored):
    assert snapshot(db) == stored
    readings = [observe(client, stored, str(row[0])) for row in stored[0]]
    listing = client.get(RUNS)
    assert listing.status_code == 200 and listing.json()["total"] == 3
    assert listing.json()["items"] == [json.loads(detail)["run"] for detail, _ in readings]
    assert snapshot(db) == stored
    return [hashlib.sha256(detail + b"\n" + events).hexdigest() for detail, events in readings]


def exercise(data, config, db):
    out = Path(data["output"])
    state = out.name.removeprefix("handoff-")
    assert state in ("RUNNING", "CANCEL_REQUESTED")
    with server(data, "api") as client:
        response = client.post("/api/v1/scenarios", json={
            "revision": 0, "definition": definition(register_targets(client)),
        })
        assert response.status_code == 201
        scenario = response.json()["scenario"]
        old = submit(client, scenario, 1)
        witness = submit(client, scenario, 2)
        queued = snapshot(db)
        interrupt(data, config, db, old)
        if state == "CANCEL_REQUESTED":
            cancel = client.post(f"{RUNS}/{old}/cancel", json={})
            assert cancel.status_code == 202 and cancel.json()["run"]["state"] == state
            assert remaining(db, old) > 0
        recovered, view, event = recover(data, client, db, old, witness, state)
        assert history(recovered, witness) == history(queued, witness)
        assert queued[0] == recovered[0]
        fresh = submit(client, scenario, 3)
        submitted = snapshot(db)
        assert len(submitted[0]) == len({row[1] for row in submitted[0]}) == 3
        assert [str(row[0]) for row in submitted[0]] == [old, witness, fresh]
        assert submitted[0][-1][2] == 3 and not submitted[3]
        for previous in (old, witness):
            assert history(submitted, previous) == history(recovered, previous)
        (new_job,) = selected(submitted[1], fresh)
        assert new_job[1:4] == ("QUEUED", 0, 0)
        assert new_job[4] >= selected(recovered[1], old)[0][6]
        assert invoke(data, fresh, "fresh") == 0
        final = snapshot(db)
        assert final[0] == submitted[0] and len(final[1]) == 3 and len(final[3]) == 1
        for previous in (old, witness):
            assert history(final, previous) == history(recovered, previous)
        (_,), (job,), events, _ = history(final, fresh)
        assert job[1:4] == ("SUCCEEDED", 1, 2) and job[12:14] == (None, None)
        assert job[4] == new_job[4]
        before = all_reads(client, db, final)
    with server(data, "restart") as client:
        after = all_reads(client, db, final)
    assert snapshot(db) == final
    save(out / "result.json", {
        "inspection": view, "transition": event, "final_quota": final[4][0][1:],
        "fresh_events": [json.loads(e[2])["type"] for e in events],
        "before_restart": before, "after_restart": after,
    })


def main(config):
    import psycopg

    from aiddos.runs.migrate import migrate

    data = json.loads(config.read_text())
    assert data["root"] == str(ROOT) and h.identity_of(data["owner"]["pid"]) == data["owner"]
    assert all(hashlib.sha256((ROOT / p).read_bytes()).hexdigest() == digest
               for p, digest in data["source"].items())
    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    params = h.connection_parameters(Path(data["socket"]))
    with psycopg.connect(**params, autocommit=True) as db:
        exercise(data, config, db)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
