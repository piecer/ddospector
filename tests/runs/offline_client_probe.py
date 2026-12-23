"""A16: new HTTP bytes, not a replacement for the historical parity fixture."""

import asyncio
import hashlib
import json
from copy import deepcopy
from pathlib import Path
from uuid import uuid4

import psycopg
from fastapi.testclient import TestClient
from http_producer_probe import seed_elapsed_deadline, server
from http_state_probe import claim
from http_terminal_probe import seed
from lease_recovery_probe import h, invoke_reconcile, snapshot
from manifest_cases import expected_bytes
from offline_durability_probe import _retired
from offline_manifest_probe import RUNS, _worker
from offline_replay_probe import maximum_version

from aiddos.api.app import create_app
from aiddos.runs.migrate import migrate
from tests.api.scenario_producer import canonical, definition, digest, register_targets


def _source(state):
    # The size helper controls only the timestamp width of the real S01 append.
    with TestClient(create_app(state_path=state), base_url="http://localhost") as client:
        spec = definition(register_targets(client))
        spec["pcap_asset"] = {"label": "declared", "sha256": "a" * 64, "size_bytes": 37}
        response = client.post("/api/v1/scenarios", json={"revision": 0, "definition": spec})
        assert response.status_code == 201
        return maximum_version(client, response.json()["scenario"])


def _receipts(output, request, queued, terminal):
    receipt = {
        "schema_version": 1,
        "request": request,
        "request_digest": hashlib.sha256(canonical(request)).hexdigest(),
        "checkpoint": None,
    }
    names = []
    for name, detail in (("initial", None), ("queued", queued), ("terminal", terminal)):
        if detail:
            receipt["checkpoint"] = {
                "run": detail["run"],
                "source_revision": detail["snapshot"]["source_revision"],
                "result_digest": detail["result"]["digest"] if detail["result"] else None,
            }
        raw = canonical(receipt)
        assert len(raw) <= 2048
        (output / f"{name}.receipt").write_bytes(raw)
        names.append(name)
    return names


def _source_errors(state, capture, request):
    # Only this case's isolated registry. O_NOFOLLOW must refuse a link even to
    # a valid sibling. Restore the original inode before allowing another write.
    path = state.with_suffix(".json.scenarios.json")
    saved = path.with_suffix(".saved")
    original = path.read_bytes()
    assert not path.is_symlink() and not saved.exists()
    path.rename(saved)
    try:
        with path.open("xb") as stream:
            stream.write(b"invalid registry")
        capture(
            "bad-source",
            "create",
            503,
            request,
            error="SCENARIO_STATE_CORRUPT",
            origin="invalid-registry",
        )
        assert path.read_bytes() == b"invalid registry"
        path.rename(path.with_suffix(".invalid"))
        path.symlink_to(saved.name)
        capture(
            "unreadable-source",
            "create",
            503,
            request,
            error="SCENARIO_STATE_UNAVAILABLE",
            origin="nofollow-registry",
        )
    finally:
        saved.replace(path)
    assert not path.is_symlink() and path.read_bytes() == original


def _digest_cases(db, capture, terminal, output):
    # Make additional SQL copies, never UPDATE the real worker publication.
    # Retain the would-be 200 body separately from the actual HTTP refusal.
    original = terminal["run"]["id"]
    cases = {}
    faults = (
        "control",
        "record",
        "record-link",
        "snapshot",
        "snapshot-link",
        "result",
        "result-link",
    )
    fields = ("request_id", "scenario_id", "scenario_digest", "scenario_version", "mode")
    for ordinal, fault in enumerate(faults, 122):
        obj = deepcopy(terminal)
        job, snap, result = obj["run"], obj["snapshot"], obj["result"]
        job.update(id=str(uuid4()), ordinal=ordinal, request_id=str(uuid4()))
        if fault == "record":
            old = snap["scenario"]["definition"]["objective"]
            snap["scenario"]["definition"]["objective"] = old.replace("😀", "😃", 1)
            assert old != snap["scenario"]["definition"]["objective"]
            job["snapshot_digest"] = snap["digest"] = digest(snap)
            result["snapshot_digest"] = snap["digest"]
            result["digest"] = digest(result)
        elif fault == "snapshot":
            snap["source_revision"] += 1
        elif fault == "record-link":
            job["scenario_digest"] = snap["digest"]
        elif fault == "snapshot-link":
            job["snapshot_digest"] = job["scenario_digest"]
        elif fault == "result":
            result["digest"] = snap["digest"]
        elif fault == "result-link":
            result["snapshot_digest"] = job["scenario_digest"]
            result["digest"] = digest(result)
        key = job["id"]
        req = canonical({k: job[k] for k in fields})
        inputs = (req, hashlib.sha256(req).hexdigest(), canonical(snap), job["snapshot_digest"])
        with db.transaction():
            db.execute(
                "INSERT INTO aiddos_runs_v1.inputs VALUES(%s,%s,%s,%s,%s,%s,%s)",
                (key, job["request_id"], ordinal, *inputs),
            )
            db.execute(
                "INSERT INTO aiddos_runs_v1.jobs SELECT %s,state,attempt,generation,created_at,"
                "started_at,updated_at,finished_at,deadline_at,cancel_requested_at,event_count,"
                "failure_code,owner_token,lease_until,step FROM aiddos_runs_v1.jobs "
                "WHERE run_id=%s",
                (key, original),
            )
            db.execute(
                "INSERT INTO aiddos_runs_v1.events SELECT %s,seq,event FROM aiddos_runs_v1.events "
                "WHERE run_id=%s",
                (key, original),
            )
            db.execute("INSERT INTO aiddos_runs_v1.results VALUES(%s,%s)", (key, canonical(result)))
            db.execute(
                "UPDATE aiddos_runs_v1.quota SET retained_count=retained_count+1,"
                "reserved_bytes=reserved_bytes+65536"
            )
        before = snapshot(db)
        assert str(before[0][-1][0]) == key and before[0][-1][3:] == inputs
        assert [(str(k), v) for k, v in before[3] if str(k) == key] == [(key, canonical(result))]
        bad = fault != "control"
        response = capture(
            "sql-" + fault,
            "detail",
            503 if bad else 200,
            key=key,
            error="RUN_STATE_CORRUPT" if bad else None,
            origin="sql-" + fault,
        )
        assert snapshot(db) == before and (bad or response == obj)
        cases[fault] = obj
    (output / "synthetic-digests.json").write_bytes(canonical(cases))


def exercise(handoff, result):
    output = Path(handoff["output"])
    state = output / "draft.json"
    data = {**handoff, "state": str(state), "environment": h.child_environment(output)}
    source = _source(state)
    value = {
        "mode": "OFFLINE",
        "scenario_id": source["id"],
        "scenario_version": source["version"],
        "scenario_digest": source["digest"],
        "request_id": str(uuid4()),
    }
    entries, states = [], set()
    with (
        psycopg.connect(**h.connection_parameters(Path(data["socket"])), autocommit=True) as db,
        server(data) as send,
    ):

        def capture(
            label, kind, status, body=None, key=None, error=None, origin="natural", peer=None
        ):
            method = "POST" if kind in {"create", "cancel"} else "GET"
            path = RUNS
            if key:
                path += ("/by-request/" if kind == "request" else "/") + key
                path += {"events": "/events", "cancel": "/cancel"}.get(kind, "")
            raw = body if isinstance(body, bytes) or body is None else canonical(body)
            folder, request = peer or ("client-wire-api", send)
            code, reply = request(method, path, raw, provenance=origin)
            assert code == status, (label, code)
            if error:
                assert reply["code"] == error
            elif "run" in reply:
                states.add(reply["run"]["state"])
            # Every trace starts with exactly one health GET. Verify the native pair.
            sequence = sum(row["folder"] == folder for row in entries) + 2
            name = f"{sequence:04d}"
            corpus = output / "producer-corpus" / folder
            metadata = json.loads((corpus / f"{name}.json").read_bytes())
            payload = (corpus / f"{name}.body").read_bytes()
            assert metadata["path"] == path and metadata["method"] == method
            assert metadata["request_hex"] == (raw.hex() if raw is not None else None)
            assert metadata["source"] == data["source"] and metadata["status"] == code
            assert payload == canonical(reply) and metadata["provenance"] == origin
            assert metadata["body_sha256"] == hashlib.sha256(payload).hexdigest()
            context = {"kind": kind, "method": method, "status": code}
            if key:
                context["id"] = key
            entries.append(
                {
                    "label": label,
                    "folder": folder,
                    "file": name,
                    "context": context,
                    "expected": error or "ACCEPT",
                    "sha256": metadata["body_sha256"],
                    "origin": origin,
                }
            )
            return reply

        def history(label, key, origin="natural"):
            # Freeze the event page before the next transition, even when the
            # later history has the same Run ID. The read must not change SQL.
            baseline = snapshot(db)
            page = capture("history-" + label, "events", 200, key=key, origin=origin)
            rows = [raw for rid, _, raw in baseline[2] if str(rid) == key]
            assert rows and rows == list(map(canonical, page["items"]))
            assert snapshot(db) == baseline

        capture("unmigrated", "list", 503, error="RUN_DB_NOT_READY", origin="no-schema")
        absent = Path(data["socket"]) / "absent"
        assert not absent.exists()
        for name, config, error in (
            ("config", {"no_socket": True}, "RUN_DB_NOT_CONFIGURED"),
            ("unavailable", {"socket": str(absent)}, "RUN_DB_UNAVAILABLE"),
        ):
            with server({**data, **config}, name) as alternate:
                capture(
                    name,
                    "list",
                    503,
                    error=error,
                    origin=name,
                    peer=("client-wire-" + name, alternate),
                )
        assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
        capture("empty", "list", 200)
        queued = capture("queued", "create", 202, value)
        run = queued["run"]["id"]
        assert queued["result"] is None and queued["run"]["state"] == "QUEUED"
        captured = queued["snapshot"]
        assert canonical(captured["scenario"]) == canonical(source)
        assert captured["digest"] == digest(captured) and captured["source_revision"] == 2
        old = capture("stale-list", "list", 200)
        assert old["items"] == [queued["run"]]
        history("queued", run)
        before = snapshot(db)
        assert list(map(len, before)) == [1, 1, 1, 0, 1]
        assert before[0][0][3] == canonical(value) and before[0][0][5] == canonical(captured)
        assert not before[3] and str(before[0][0][0]) == run
        instance, code = _worker(data, run, "selected", 0)
        after = snapshot(db)
        assert after[0] == before[0] and after[1][0][1:4] == ("SUCCEEDED", 1, 2)
        assert after[4] == [(True, 1, 0, 0, 65536)]
        terminal = capture("terminal", "detail", 200, key=run)
        assert capture("by-request", "request", 200, key=value["request_id"]) == terminal
        assert capture("replay", "create", 200, value) == terminal
        assert capture("sticky", "cancel", 200, {}, run) == terminal
        events = capture("history", "events", 200, key=run)
        expected = expected_bytes(
            captured["digest"],
            source["definition"],
            ("ALLOW", "ALLOW", False),
            source["definition"]["evidence_requirements"],
            "DECLARED_UNVERIFIED",
        )
        assert after[3] == [(after[0][0][0], expected)]
        assert canonical(terminal["result"]) == expected
        assert terminal["run"]["id"] == run and terminal["snapshot"] == captured
        assert [raw for _, _, raw in after[2]] == list(map(canonical, events["items"]))
        assert len(after[2]) == 5 and snapshot(db) == after
        (output / "stored.result").write_bytes(after[3][0][1])
        (output / "stored.snapshot").write_bytes(after[0][0][5])
        (output / "stored.request").write_bytes(after[0][0][3])
        receipts = _receipts(output, value, queued, terminal)
        capture("missing", "detail", 404, key=str(uuid4()), error="RUN_NOT_FOUND")
        capture("malformed", "create", 422, b"{", error="VALIDATION_ERROR")
        capture("large", "create", 413, b" " * 1025, error="RUN_BODY_TOO_LARGE")
        capture(
            "conflict",
            "create",
            409,
            {**value, "scenario_version": 1},
            error="RUN_IDEMPOTENCY_CONFLICT",
        )
        fresh = {**value, "request_id": str(uuid4())}
        # The OFFLINE endpoint refuses LIVE before admission, regardless of runtime flags.
        capture("denied", "create", 409, {**fresh, "mode": "LIVE"}, error="LIVE_NOT_AVAILABLE")
        capture(
            "missing-source",
            "create",
            404,
            {**fresh, "scenario_id": str(uuid4())},
            error="RUN_SOURCE_NOT_FOUND",
        )
        capture(
            "source-conflict",
            "create",
            409,
            {**fresh, "scenario_version": 1},
            error="RUN_SOURCE_CONFLICT",
        )
        _source_errors(state, capture, fresh)
        assert snapshot(db) == after

        def enqueue(label):
            return capture(label, "create", 202, {**value, "request_id": str(uuid4())})

        other = enqueue("other")["run"]["id"]
        with db.transaction():
            db.execute("SELECT singleton FROM aiddos_runs_v1.quota FOR UPDATE")
            capture("busy", "cancel", 429, {}, other, "RUN_BUSY", "quota-lock")
        cancelled = capture("cancelled", "cancel", 200, {}, other)
        assert cancelled["run"]["state"] == "CANCELLED"
        history("cancelled", other)
        # These transitions use disclosed SQL setup, not claims by a live daemon.
        failed = enqueue("failure-start")
        seed(data, failed, "FAILED")
        capture("failed", "detail", 200, key=failed["run"]["id"], origin="sql-terminal")
        history("failed", failed["run"]["id"], "sql-terminal")
        elapsed = enqueue("timeout-start")["run"]["id"]
        seed_elapsed_deadline(data, elapsed)
        capture("timed-out", "cancel", 200, {}, elapsed, origin="sql-aged")
        history("timed-out", elapsed, "sql-aged")
        key = enqueue("before-claim")["run"]["id"]
        claim(data, key, expired=True)
        active = capture("running", "detail", 200, key=key, origin="sql-claim")
        history("running", key, "sql-claim")
        exit_code, action = invoke_reconcile(
            data,
            "reconcile",
            "--run-id",
            key,
            "--expected-state",
            "RUNNING",
            "--expected-generation",
            str(active["run"]["generation"]),
        )
        assert exit_code == 0 and action["status"] == "RECONCILED"
        requeued = capture("requeued", "detail", 200, key=key, origin="sql-claim-reconciled")
        assert requeued["run"]["state"] == "QUEUED" and requeued["run"]["attempt"] == 1
        history("requeued", key, "sql-claim-reconciled")
        pending = enqueue("before-pending")["run"]["id"]
        claim(data, pending)
        capture("pending", "cancel", 202, {}, pending, origin="sql-claim")
        history("pending", pending, "sql-claim")
        capture("final-list", "list", 200, origin="mixed-sql-and-worker")
        final = snapshot(db)
        assert final[0][0] == before[0][0] and final[3] == after[3]
        assert final[4] == [(True, 6, 2, 1, 6 * 65536)]
        waiting = [enqueue(f"fill-{index}")["run"]["id"] for index in range(14)]
        full = snapshot(db)
        assert full[4] == [(True, 20, 16, 1, 20 * 65536)]
        capture("full", "create", 429, fresh, error="RUN_QUEUE_FULL")
        assert snapshot(db) == full
        with server({**data, "case": "uncertain"}, "ack") as alternate:
            capture(
                "uncertain",
                "cancel",
                503,
                {},
                waiting[0],
                "RUN_COMMIT_UNCERTAIN",
                "injected-lost-ack",
                ("uncertain-ack", alternate),
            )
        assert (output / "commit-ack-fault-fired").is_file()
        recovered = capture("ack-readback", "detail", 200, key=waiting[0])
        assert recovered["run"]["state"] == "CANCELLED"
        for index, current in enumerate(waiting[1:]):
            capture(f"release-{index}", "cancel", 200, {}, current)
        for ordinal in range(21, 122):
            row = enqueue(f"retain-{ordinal}")["run"]
            assert row["ordinal"] == ordinal
            capture(f"finish-{ordinal}", "cancel", 200, {}, row["id"])
        _digest_cases(db, capture, terminal, output)
        retained = snapshot(db)
        assert retained[4] == [(True, 128, 2, 1, 128 * 65536)]
        capture("retained", "create", 409, fresh, error="RUN_RETENTION_FULL")
        assert snapshot(db) == retained
        # Last observation only: inconsistent counters in this disposable database.
        db.execute("UPDATE aiddos_runs_v1.quota SET unfinished_count=1")
        damaged = snapshot(db)
        capture("corrupt", "detail", 503, key=run, error="RUN_STATE_CORRUPT", origin="sql-quota")
        assert snapshot(db) == damaged
    result["api"] = _retired(output)
    (output / "wire.json").write_bytes(canonical(entries))
    result["client_wire"] = {
        "source_bytes": len(canonical(source)),
        "worker_exit": code,
        "instance": instance,
        "states": sorted(states),
        "kinds": sorted({row["context"]["kind"] for row in entries}),
        "receipts": receipts,
        "entry_count": len(entries),
    }
