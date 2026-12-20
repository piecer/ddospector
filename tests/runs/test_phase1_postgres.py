"""Supervised OFFLINE proofs on private PostgreSQL, not the deferred W2 campaign."""

import hashlib
import json
import sys
from pathlib import Path

import pytest

from tools import s02_harness as h

pytestmark = pytest.mark.requires_docker

ROOT = Path(__file__).resolve().parents[2]


def test_recovery_probe_reaps_both_children_on_timeout(tmp_path):
    # Test the supervisor independently of Docker and the worker's DB logic.
    script = Path(__file__).with_name("lease_recovery_probe.py").resolve()
    events = []
    result = h.run_child(
        [sys.executable, str(script), "--timeout-control", str(tmp_path)],
        tmp_path, 10, events.append,
    )
    assert not result.timed_out and result.code == 0, result.stderr
    pids = set()
    for label in ("interrupted", "contender"):
        start = json.loads((tmp_path / f"{label}-started.json").read_text())
        end = json.loads((tmp_path / f"{label}-exit.json").read_text())
        assert start["parent"] == start["group"] == events[0]["pid"]
        assert start["identity"] == end["identity"]
        pids.add(end["identity"]["pid"])
        assert end["absent"] and end["timed_out"] and end["code"] < 0
    assert len(pids) == 2


def run_probe(owned_pg, script, label):
    owned_pg.revalidate()
    output = owned_pg.directory / label
    output.mkdir()
    handoff = {
        "root": str(ROOT), "socket": str(owned_pg.socket), "output": str(output),
        "owner": owned_pg.owner_process,
        "source": {
            str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted((ROOT / "src").rglob("*.py"))
        },
    }
    config = output / "handoff.json"
    config.write_text(json.dumps(handoff, indent=2) + "\n")
    events = []
    result = h.run_child(
        [sys.executable, str(Path(__file__).with_name(script).resolve()), str(config)],
        output, 60, events.append,
    )
    (output / "launch.json").write_text(json.dumps({
        "code": result.code, "timed_out": result.timed_out, "events": events,
        "stdout": result.stdout, "stderr": result.stderr,
    }, indent=2) + "\n")
    assert not result.timed_out and result.code == 0, str(output)
    return json.loads((output / "result.json").read_text())


def test_selected_run_real_postgresql_and_separate_process(owned_pg):
    value = run_probe(owned_pg, "phase1_probe.py", "phase1-normal")
    assert value["state"] == "SUCCEEDED" and value["attempt"] == 1
    assert value["other_run_untouched"] and value["repeat_refused"]
    assert value["stored_result_matches_http"]
    assert value["operator_reconcile"] == {
        "inspected_live_lease": True,
        "expired_action": "REQUEUED",
        "event": "REQUEUED",
        "stale_compare_and_set": "CONFLICT",
    }


def test_supervised_recovery_fences_late_completion(owned_pg):
    value = run_probe(owned_pg, "lease_recovery_probe.py", "lease-recovery")
    # In contrast to the normal proof, admission and retirement must concern
    # the SAME interrupted request, not a SQL-seeded prior attempt.
    assert value.get("previous_attempt_refused") == "INTERRUPTED_AFTER_COMPILE"
    output = owned_pg.directory / "lease-recovery"
    launch = json.loads((output / "launch.json").read_text())
    probe_pid = launch["events"][0]["pid"]
    # A detached contender would escape the harness's process-group timeout.
    for label in value["worker_exits"]:
        started = json.loads((output / f"{label}-started.json").read_text())
        retired = json.loads((output / f"{label}-exit.json").read_text())
        assert started["parent"] == started["group"] == probe_pid
        assert started["identity"] == retired["identity"]
        assert retired["absent"] and not retired["timed_out"]
        assert retired["code"] == value["worker_exits"][label]
    assert value["lock_status"] == "BUSY"
    assert value["operator_reconcile"] == {
        "active": "NOT_ELIGIBLE",
        "wrong_state": "CONFLICT",
        "wrong_generation": "CONFLICT",
        "event": "REQUEUED",
        "repeat": "CONFLICT",
    }
    assert value["worker_exits"] == {
        "contender": 78, "interrupted": 130, "unresolved": 69,
        "requeued": 69, "new_run": 0, "repeat": 69,
    }
    assert value["remaining_before"] > 0 >= value["remaining_after"]
    assert value["stale_tuple"] == {
        key: ["heartbeat", "completion"] for key in ("attempt", "generation", "owner_token")
    }
    assert value["expired"] == value["after_success"] == ["heartbeat", "completion"]
    prefix = ["QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED"]
    assert value["old_events"] == [*prefix, "REQUEUED"]
    assert value["new_events"] == [*prefix, "SUCCEEDED"]
    assert value["final_quota"] == [2, 1, 0, 131072]


# Case name: first lock holder / cancel commit / terminal publication commit.
@pytest.mark.parametrize("case,http_status,api_code,worker_exit,reason", [
    ("cancel-normal-normal", 202, None, 1, "WORKER_ACK"),
    ("cancel-lost-normal", 503, "RUN_COMMIT_UNCERTAIN", 1, "WORKER_ACK"),
    ("cancel-drop-normal", 503, "RUN_COMMIT_UNCERTAIN", 0, None),
    ("cancel-before-normal", 503, "RUN_DB_UNAVAILABLE", 0, None),
    ("cancel-lost-lost", 503, "RUN_COMMIT_UNCERTAIN", 75, "WORKER_ACK"),
    ("cancel-normal-drop", 202, None, 75, "LEASE_REVOKED"),
    ("worker-normal-normal", 200, None, 0, None),
    ("worker-normal-lost", 200, None, 75, None),
    ("worker-normal-08007", 200, None, 75, None),
    ("cancel-normal-40003", 202, None, 75, "WORKER_ACK"),
    ("worker-normal-drop", 202, None, 75, "LEASE_REVOKED"),
])
def test_supervised_cancel_publication_race(
    owned_pg, case, http_status, api_code, worker_exit, reason,
):
    value = run_probe(owned_pg, "cancel_race_probe.py", case)
    first, api_fault, worker_fault = case.split("-")
    assert value["blocked_by"] == first, "sequential calls are not a PostgreSQL race"
    assert value["http_status"] == http_status
    assert value["worker_exit"] == worker_exit
    assert value["api_code"] == api_code
    assert value["worker_error"] == ("COMMIT_UNCERTAIN" if worker_exit == 75 else None)
    assert value["faults"] == {
        k: v for k, v in (("cancel", api_fault), ("worker", worker_fault)) if v != "normal"
    }
    terminal = "CANCELLED" if reason else "SUCCEEDED"
    assert value["first_read"] == ("CANCEL_REQUESTED" if reason == "LEASE_REVOKED" else terminal)
    assert value["terminal"] == terminal and value["reason"] == reason
    prefix = ["QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED"]
    assert value["events"] == prefix + (["CANCEL_REQUESTED"] if reason else []) + [terminal]
    assert value["results"] == int(not reason) and value["quota"] == [1, 0, 0, 65536]
    output = owned_pg.directory / case
    started = json.loads((output / "worker-started.json").read_text())
    end = json.loads((output / "worker-exit.json").read_text())
    probe_pid = json.loads((output / "launch.json").read_text())["events"][0]["pid"]
    assert started["parent"] == started["group"] == probe_pid
    assert started["identity"] == end["identity"]
    assert end["code"] == worker_exit and end["absent"] and not end["timed_out"]


@pytest.mark.parametrize("state,action,reason,unfinished", [
    ("RUNNING", "REQUEUED", "LEASE_EXPIRED", 2),
    ("CANCEL_REQUESTED", "CANCELLED", "LEASE_REVOKED", 1),
])
def test_operator_handoff_to_fresh_run(owned_pg, state, action, reason, unfinished):
    label = f"handoff-{state}"
    report = run_probe(owned_pg, "operator_handoff_probe.py", label)
    output = owned_pg.directory / label
    parent = json.loads((output / "launch.json").read_text())["events"][0]["pid"]
    exits = {
        "interrupted": 130, "contender": 78, "live": 0, "blocked": 69, "expired": 0,
        "handoff": 0, "stale": 69, "fresh": 0, "api": -15, "restart": -15,
    }
    for name, code in exits.items():
        start = json.loads((output / f"{name}-started.json").read_text())
        end = json.loads((output / f"{name}-exit.json").read_text())
        assert start["parent"] == start["group"] == parent
        assert start["identity"] == end["identity"]
        assert end["code"] == code and end["absent"] and not end["timed_out"]
        if name in ("api", "restart"):
            binding = json.loads((output / f"{name}-binding.json").read_text())
            assert binding["pid"] == start["identity"]["pid"]
            assert binding["start"] == start["identity"]["start_ticks"]
    assert report["final_quota"] == [3, unfinished, 0, 196608]
    assert report["inspection"]["state"] == state
    assert report["inspection"]["eligible_action"] == action
    assert report["transition"]["type"] == action and report["transition"]["reason"] == reason
    assert report["transition"]["generation"] == 2
    assert report["fresh_events"] == [
        "QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED", "SUCCEEDED",
    ]
    assert report["before_restart"] == report["after_restart"]
    assert len(set(report["after_restart"])) == 3
