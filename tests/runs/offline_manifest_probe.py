"""A14: real S01 and OFFLINE HTTP, independent SQL, serial --run-id processes."""

import asyncio
import hashlib
import json
from datetime import UTC
from pathlib import Path
from uuid import uuid4

import psycopg
from http_producer_probe import server
from lease_recovery_probe import h, invoke, snapshot
from manifest_cases import SHARDS, categories, expected_bytes
from offline_durability_probe import _check_wire, _retired

from aiddos.runs import offline
from aiddos.runs.migrate import migrate
from tests.api.scenario_producer import canonical, definition, digest

RUNS = "/api/v1/offline-runs"
STEPS = ("QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED", "SUCCEEDED")


def _source(send, targets, revision, variant):
    _, (profile, protocol, declared, status), policy, resources, evidence = variant
    action, delivery, detection = policy
    # Vary non-categorical values too. The asset is only a declaration, never a path.
    spec = definition(targets)
    spec.update(
        profile_id=profile,
        protocol=protocol,
        ip_version=6 if revision % 2 else 4,
        expected_action=action,
        delivery_expectation=delivery,
        detection_required=detection,
        pcap_asset={"label": "선언 전용", "sha256": "b" * 64, "size_bytes": 64}
        if declared
        else None,
        success_criteria={
            "minimum_delivery_pct": 89 if delivery == "ALLOW" else 0,
            "maximum_delivery_pct": 100 if delivery == "ALLOW" else 3,
            "detection_deadline_ms": 1234 if detection else None,
        },
        evidence_requirements=list(reversed(evidence)),
    )
    # Disjoint values expose swapped units; varying them exposes hard-coded defaults.
    spec["traffic_budget"].update(
        max_connections=revision,
        duration_seconds=30 + revision,
        max_pps=100 + revision,
        max_packets=1_000 + revision,
        max_bps=10_000 + revision,
        max_bytes=100_000 + revision,
    )
    spec["stop_conditions"].update(
        max_legitimate_loss_pct=revision % 5, max_service_latency_ms=200 + revision
    )
    for field, active, limit in zip(
        ("max_cpu_pct", "max_memory_pct", "max_sessions"), resources, (71, 83, 99), strict=True
    ):
        spec["stop_conditions"][field] = limit if active else None
    code, receipt = send(
        "POST", "/api/v1/scenarios", {"revision": revision - 1, "definition": spec}
    )
    assert code == 201 and receipt["revision"] == revision
    source = receipt["scenario"]
    assert source["execution_enabled"] is False and source["version"] == 1
    assert canonical(source["definition"]) == canonical(spec) and source["digest"] == digest(source)
    captured = {
        "schema_version": 1,
        "task": "offline_manifest_v1",
        "source_revision": revision,
        "scenario": source,
    }
    captured["digest"] = digest(captured)
    expected = expected_bytes(
        captured["digest"], spec, policy, spec["evidence_requirements"], status
    )
    assert 0 < len(expected) <= 8192
    return captured, expected


def _admit(send, wire, captured):
    source = captured["scenario"]
    value = {
        "request_id": str(uuid4()),
        "mode": "OFFLINE",
        "scenario_id": source["id"],
        "scenario_version": source["version"],
        "scenario_digest": source["digest"],
    }
    raw = canonical(value)
    code, reply = send("POST", RUNS, raw)
    assert code == 202 and reply["result"] is None and reply["run"]["state"] == "QUEUED"
    assert canonical(reply["snapshot"]) == canonical(captured)
    assert reply["run"]["request_id"] == value["request_id"]
    wire.append(("POST", RUNS, raw, 202, reply))
    return reply["run"]["id"], raw


def _worker(data, run_id, label, expected_exit):
    # The readiness line alone proves neither completion nor publication.
    output = Path(data["output"])
    code = invoke(data, run_id, label)
    assert code == expected_exit
    start = json.loads((output / f"{label}-started.json").read_bytes())
    exit_record = json.loads((output / f"{label}-exit.json").read_bytes())
    assert start["identity"] == exit_record["identity"]
    assert exit_record["code"] == code and exit_record["absent"] and not exit_record["timed_out"]
    stderr = (output / f"{label}.stderr").read_bytes()
    assert stderr in (b"", h.WARNING)
    stdout = (output / f"{label}.stdout").read_bytes()
    ready = h.closed_json(stdout, 256)
    instance = ready["worker_instance"]
    record = {"status": "ready", "schema_version": 1, "worker_instance": instance}
    assert stdout == canonical(record) + b"\n"
    return instance, code


def _modeled_attempts(row, expected):
    # Change claim metadata in memory only. No SQL write, retry or new lease.
    run_id, key, _, raw, request_hash, captured, snapshot_hash = row
    hashes = []
    for attempt, generation in ((1, 1), (2, 3), (3, 5)):
        claim = {
            "run_id": run_id,
            "request_id": str(key),
            "request": raw,
            "request_digest": request_hash,
            "snapshot": captured,
            "snapshot_digest": snapshot_hash,
            "attempt": attempt,
            "generation": generation,
            "owner_token": uuid4(),
        }
        verified = offline.verify_claim(claim)
        compiled = offline.compile_manifest(verified)
        assert compiled == expected and canonical(verified) == captured
        hashes.append(hashlib.sha256(compiled).hexdigest())
    return hashes


def _others(rows, selected):
    # Exclude only the selected job, event and result rows, never its immutable inputs.
    return rows[0], [[r for r in table if str(r[0]) != selected] for table in rows[1:4]]


def _publish(data, db, send, wire, before, item, expected):
    run_id, raw = item
    (row,) = [r for r in before[0] if str(r[0]) == run_id]
    key, request_id, ordinal, request, request_hash, captured, snapshot_hash = row
    assert request == raw and request_hash == hashlib.sha256(raw).hexdigest()
    assert str(request_id) == json.loads(raw)["request_id"]
    (queued,) = [r for r in before[1] if r[0] == key]
    assert queued[1:4] == ("QUEUED", 0, 0) and queued[10:] == (1, None, None, None, 0)
    assert not any(r[0] == key for r in before[3])
    label = f"worker-{ordinal:02d}"
    instance, _ = _worker(data, run_id, label, 0)
    after = snapshot(db)
    assert _others(after, run_id) == _others(before, run_id)
    ((_, retained, pending, leased, reserved),) = before[4]
    assert leased == 0 and after[4] == [(True, retained, pending - 1, 0, reserved)]
    (job,) = [r for r in after[1] if r[0] == key]
    assert job[1:4] == ("SUCCEEDED", 1, 2) and job[10:] == (5, None, None, None, 2)
    assert job[4] == queued[4] <= job[5] <= job[6] == job[7] < job[8] == queued[8]
    (stored,) = [body for k, body in after[3] if k == key]
    assert stored == expected
    for suffix, blob in (("request", request), ("snapshot", captured), ("result", stored)):
        (Path(data["output"]) / f"{label}.{suffix}").write_bytes(blob)
    history = [(seq, body) for k, seq, body in after[2] if k == key]
    assert history[:1] == [(seq, body) for k, seq, body in before[2] if k == key]
    events = [json.loads(body) for _, body in history]
    assert [e["type"] for e in events] == list(STEPS)
    assert history == [(i, canonical(e)) for i, e in enumerate(events, 1)]
    started = job[5].astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")
    assert events[1]["at"] == started

    path = RUNS + "/" + run_id
    code, detail = send("GET", path)
    assert code == 200 and canonical(detail["result"]) == stored
    assert canonical(detail["snapshot"]) == captured
    run = detail["run"]
    assert (run["id"], run["request_id"], run["ordinal"]) == (run_id, str(request_id), ordinal)
    assert run["state"] == "SUCCEEDED" and run["attempt"] == 1 and run["generation"] == 2
    assert run["snapshot_digest"] == snapshot_hash and run["started_at"] == started
    wire.append(("GET", path, None, 200, detail))
    lookup = RUNS + "/by-request/" + str(request_id)
    assert send("GET", lookup) == (200, detail)
    wire.append(("GET", lookup, None, 200, detail))
    page = {
        "schema_version": 1,
        "run_id": run_id,
        "after": 0,
        "limit": 16,
        "total": 5,
        "items": events,
        "next_after": None,
    }
    assert send("GET", path + "/events") == (200, page)
    wire.append(("GET", path + "/events", None, 200, page))
    return after, {
        "run_id": run_id,
        "request_id": str(request_id),
        "ordinal": ordinal,
        "attempt": job[2],
        "started_at": started,
        "worker_instance": instance,
        "bytes": len(stored),
        "sha256": hashlib.sha256(stored).hexdigest(),
    }


def exercise(handoff, result):
    output = Path(handoff["output"])
    data = {
        **handoff,
        "state": str(output / "draft.json"),
        "environment": h.child_environment(output),
    }
    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    shard = int(data["case"].removeprefix("manifest-"))
    assert 0 <= shard < SHARDS
    wire, pairs, targets = [], [], []
    with (
        psycopg.connect(**h.connection_parameters(Path(data["socket"])), autocommit=True) as db,
        server(data) as send,
    ):
        for kind in ("DUT", "SINK"):
            code, target = send(
                "POST",
                "/api/v1/targets",
                {"name": kind, "kind": kind, "address": "offline.invalid"},
            )
            assert code == 201
            targets.append(target)
        for revision, variant in enumerate(list(categories())[shard::SHARDS], 1):
            captured, expected = _source(send, targets, revision, variant)
            older = _admit(send, wire, captured)
            newer = _admit(send, wire, captured)
            rows = snapshot(db)
            count = 2 * revision
            assert len(rows[0]) == count and rows[4] == [(True, count, 2, 0, count * 65536)]
            assert [str(row[0]) for row in rows[0][-2:]] == [older[0], newer[0]]
            for row in rows[0][-2:]:
                assert row[5] == canonical(captured) and row[6] == captured["digest"]
            # Select the newer sibling first: a worker which just takes the queue head fails.
            rows, first = _publish(data, db, send, wire, rows, newer, expected)
            if revision == 1:
                _, result["rerun_exit"] = _worker(data, newer[0], "rerun", 69)
                assert snapshot(db) == rows
            rows, second = _publish(data, db, send, wire, rows, older, expected)
            assert snapshot(db) == rows
            pairs.append(
                {
                    "category": variant[0],
                    "snapshot_digest": captured["digest"],
                    "runs": [first, second],
                    "modeled_attempt_hashes": _modeled_attempts(rows[0][-1], expected),
                }
            )
        result["quota"] = list(rows[4][0][1:])
    result["api"] = _retired(output)
    result["statuses"] = _check_wire(data, wire)
    result["manifests"] = pairs
