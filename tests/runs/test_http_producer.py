"""Real HTTP producer cases on an exclusively owned PostgreSQL instance."""

import hashlib
import json
import sys
from pathlib import Path

import pytest

from tools import s02_harness as h

pytestmark = pytest.mark.requires_docker

ROOT = Path(__file__).resolve().parents[2]


def probe(owner, case):
    owner.check_work()
    owner.revalidate()
    output = owner.directory / ("http-" + case)
    output.mkdir()
    handoff = {
        "root": str(ROOT),
        "prefix": str(ROOT / ".venv"),
        "python": str(ROOT / ".venv/bin/python"),
        "owner": owner.owner_process,
        "socket": str(owner.socket),
        "socket_root": str(owner.socket.parent.parent),
        "output": str(output),
        "environment": h.child_environment(output),
        "case": case,
        "source": {
            str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted((ROOT / "src").rglob("*.py"))
        },
    }
    if case in {"denials", "pages", "readiness", "outage"}:
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/test_http_producer.py",
            "tests/runs/http_producer_probe.py",
            *(
                ("tests/runs/http_denial_probe.py",)
                if case == "denials"
                else ("tests/runs/http_read_probe.py", "tests/runs/http_page_probe.py")
            ),
            "tests/runs/http_state_probe.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    path = output / "handoff.json"
    path.write_text(json.dumps(handoff, indent=2) + "\n")
    assert Path(sys.prefix) == ROOT / ".venv"
    observations = []

    def launch():
        return h.run_child(
            [handoff["python"], str(ROOT / "tests/runs/http_producer_probe.py"), str(path)],
            output,
            60,
            observations.append,
        )

    if case == "outage":
        import time
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(launch)
            for action in ("stop", "start"):
                until = time.monotonic() + 30
                while not (output / ("request-" + action)).exists():
                    assert not pending.done() and time.monotonic() < until
                    time.sleep(0.02)
                owner.revalidate()
                if action == "stop":
                    owner.call("stop", "--timeout", "2", owner.cid, timeout=5)
                else:
                    owner.call("start", owner.cid)
                owner.revalidate()
                (output / ("done-" + action)).write_text("owned exact container action complete\n")
            result = pending.result(timeout=30)
    else:
        result = launch()
    (output / "launch.json").write_text(
        json.dumps(
            {
                "observations": observations,
                "actual_exit": result.code,
                "timed_out": result.timed_out,
                "stdout": result.stdout,
                "stderr": result.stderr,
            },
            indent=2,
        )
        + "\n"
    )
    assert not result.timed_out
    assert result.code == 0, f"HTTP_PROBE_FAILED: {output}"
    return json.loads((output / "result.json").read_text())


def test_http_rejections_precede_admission_and_outbound(owned_pg, record_property):
    directory = owned_pg.directory / "http-denials"
    record_property("evidence_directory", str(directory))
    assert probe(owned_pg, "denials")["verified"]
    proof = json.loads((directory / "denials.json").read_bytes())
    # Keep the coverage floor independent of the generator and its wire trace.
    assert len(proof["rejected"]) >= 72
    for name, status in (
        ("live-malformed", 422),
        ("live-duplicate", 422),
        ("live-exponent", 422),
        ("invalid-utf8", 422),
        ("offline-keys", 422),
        ("offline-boolean", 422),
        ("offline-digest", 422),
        ("id-by-request/bad", 422),
        ("list-encoded", 422),
        ("events-duplicate", 422),
        ("cancel-keys", 422),
        ("request-body", 400),
        ("method-PUT", 405),
        ("live-no-json", 415),
        ("live-oversize", 413),
        ("live-max", 409),
        ("live-existing-key", 409),
        ("live-valid", 409),
        ("legacy-malformed", 409),
        ("legacy-empty", 409),
    ):
        assert proof["rejected"][name] == status
    assert proof["unchanged"] and not proof["outbound"]
    assert proof["controls"] == ["admission", "db", "source"]
    assert proof["quota"] == [1, 1, 0, 65536]


def test_http_list_stable_through_and_raw_query(owned_pg):
    assert probe(owned_pg, "list")["verified"]


def test_http_events_pagination_existence_integrity(owned_pg):
    assert probe(owned_pg, "events")["verified"]


def test_http_failed_snapshot_summary_is_not_detail(owned_pg):
    assert probe(owned_pg, "failed-summary")["verified"]


def test_http_queued_cancel_atomic_idempotent(owned_pg):
    assert probe(owned_pg, "cancel-queued")["verified"]


def test_http_running_cancel_truthful_pending(owned_pg):
    assert probe(owned_pg, "cancel-running")["verified"]


def test_http_expired_cancel_revokes_lease(owned_pg):
    assert probe(owned_pg, "cancel-expired")["verified"]


def test_http_deadline_precedes_new_cancellation(owned_pg):
    assert probe(owned_pg, "cancel-deadline")["verified"]


def read_proof(owner, case, record_property):
    directory = owner.directory / ("http-" + case)
    record_property("read_directory", str(directory))
    assert probe(owner, case)["verified"]
    apis = sorted(directory.glob("api*-started.json"))
    assert len(apis) == {"pages": 2, "readiness": 5, "outage": 4}[case]
    for path in apis:
        label = path.name.removesuffix("-started.json")
        exited = json.loads((directory / f"{label}-exit.json").read_bytes())
        assert exited["identity"] == json.loads(path.read_bytes())["identity"]
        assert exited["reaped"] and exited["absent"] and not exited["rescued"]
        (drain,) = [
            json.loads(line)
            for line in (directory / f"{label}-stderr.log").read_bytes().splitlines()
            if b'"s02_api_drain"' in line
        ]
        assert drain["outcome"] == "CLEAN"
        for key in ("retained_operations", "source_pending", "db_pending", "disposal_unconfirmed"):
            assert drain[key] == 0
    return json.loads((directory / "reads.json").read_bytes())


def test_http_concurrent_list_and_event_snapshots(owned_pg, record_property):
    proof = read_proof(owned_pg, "pages", record_property)
    assert proof["overlaps"] == ["first", "bounded", "events"]
    assert proof["ordinals"] == [1, 2, 3, 4, 5]
    assert proof["fresh"] == [1, 2, 3, 4, 5, 6, 7]
    assert proof["events"] == [1, 2]


def test_http_empty_requires_ready_storage(owned_pg, record_property):
    proof = read_proof(owned_pg, "readiness", record_property)
    assert proof["refusals"] == dict.fromkeys(("schema", "config", "driver", "settings"), 4)
    assert proof["healthy"] == [200, 404, 404, 404]


def test_http_outage_restart_all_read_families_no_cache(owned_pg, record_property):
    proof = read_proof(owned_pg, "outage", record_property)
    assert proof["postmaster_before"] != proof["postmaster_after"]
    assert proof["unavailable"] == [12, 12]
    assert proof["recovered"] == [["CANCELLED", "TIMED_OUT", "QUEUED"]] * 2
    assert proof["unchanged"]


def test_http_sql_lock_orders_atomic_visibility_and_fresh_clock(owned_pg):
    assert probe(owned_pg, "locks")["verified"]


def test_http_natural_16_unfinished_128_retained_and_full_pagination(owned_pg):
    assert probe(owned_pg, "caps")["verified"]


def test_http_cancel_uncommitted_visibility_and_rollback(owned_pg):
    assert probe(owned_pg, "atomic")["verified"]


def test_http_cancel_readiness_existence_integrity_before_arbitration(owned_pg):
    assert probe(owned_pg, "priority")["verified"]


def test_http_sql_terminal_stickiness_and_long_event_pages(owned_pg):
    assert probe(owned_pg, "terminal")["verified"]


def test_http_cancel_uncertain_ack_recovers_exact_committed_terminal(owned_pg):
    assert probe(owned_pg, "uncertain")["verified"]


def test_http_missing_job_is_corrupt_not_missing_identity(owned_pg):
    assert probe(owned_pg, "orphan")["verified"]
