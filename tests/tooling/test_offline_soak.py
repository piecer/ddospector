"""Synthetic CLI rehearsal: no device, credentials, database, or system timer."""

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def encode(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def plan():
    return {
        "kind": "offline_schedule_v1",
        "dataset": "SYNTHETIC",
        "jobs": [{"due_ms": 0, "batch_sha256": "a" * 64, "binding_sha256": "b" * 64}],
    }


def arguments(source, pin, target):
    return [
        "--input",
        str(source),
        "--schedule-sha256",
        pin,
        "--output",
        str(target),
        "--rounds",
        "2",
        "--pause-ms",
        "0",
        "--max-p95-ms",
        "1000",
        "--max-rss-mib",
        "256",
    ]


@pytest.mark.parametrize(
    "bad",
    [
        "observation",
        "pin",
        "future",
        "duplicate",
        "link",
        "nested",
        "existing",
        "size",
    ],
)
def test_invalid_scope_never_builds_or_publishes(tmp_path, bad):
    source = tmp_path / "private-input"
    source.mkdir()
    target = tmp_path / "audit"
    meta = plan()
    if bad == "observation":
        meta["dataset"] = "OBSERVATION"
    if bad == "future":
        meta["jobs"][0]["due_ms"] = 1
    data = encode(meta)
    if bad == "duplicate":
        data = b'{"dataset":"OBSERVATION",' + data[1:]
    if bad == "size":
        data += b" " * 8192
    schedule = source / "schedule.json"
    schedule.write_bytes(data)
    if bad == "link":
        schedule.rename(source / "copy")
        schedule.symlink_to("copy")
    if bad == "nested":
        target = source / "nested"
    if bad == "existing":
        target.mkdir()
        (target / "keep").write_bytes(b"untouched")
    pin = "0" * 64 if bad == "pin" else sha(data)
    proc = subprocess.run(
        [sys.executable, "-B", "-m", "tools.offline_soak", *arguments(source, pin, target)],
        cwd=ROOT,
        capture_output=True,
        env={"PATH": ""},
        timeout=5,
    )
    assert proc.returncode == 2 and not proc.stdout
    assert proc.stderr == b"Offline rehearsal rejected: INPUT.\n"
    assert schedule.read_bytes() == data
    if bad == "existing":
        assert list(target.iterdir()) == [target / "keep"]
        assert (target / "keep").read_bytes() == b"untouched"
    else:
        assert not target.exists()


@pytest.mark.parametrize(
    ("option", "value"),
    [
        ("--rounds", "1"),
        ("--rounds", "301"),
        ("--pause-ms", "-1"),
        ("--pause-ms", "1001"),
        ("--max-p95-ms", "0"),
        ("--max-rss-mib", "0"),
    ],
)
def test_bounds_before_build(tmp_path, option, value):
    from tools import offline_soak

    args = arguments(tmp_path, "a" * 64, tmp_path / "audit")
    args[args.index(option) + 1] = value
    with pytest.raises(SystemExit) as exc:
        offline_soak.parse(args)
    assert exc.value.code == 2


def test_p95_is_nearest_rank_and_limits_compare_before_display_rounding():
    from tools.offline_soak import metrics

    # The largest of 20 samples does not set p95, but it does set peak RSS.
    results = [(1_000_000, 1024)] * 18 + [(8_000_000_000, 2049), (2_000_000, 2048)]
    assert metrics(results, 2, 2) == {
        "rounds": 20,
        "p95_ns": 2_000_000,
        "peak_rss_kib": 2049,
        "max_ns": 8_000_000_000,
        "exceeded": ["RSS"],
    }
    results[-1] = (2_000_001, 1)
    assert metrics(results, 2, 2)["exceeded"] == ["P95", "RSS"]
    assert metrics(results[:18], 1, 1)["exceeded"] == []


def baseline():
    policy = plan()["jobs"][0]
    queue = {
        "kind": "offline_review_queue_v1",
        "batch_sha256": policy["batch_sha256"],
        "scope": "SYNTHETIC_REGRESSION_ONLY",
        "dataset": "SYNTHETIC",
        "status": "INCONCLUSIVE",
        "defense_verdict": None,
        "incomplete": True,
        "review_order": [1],
        "cases": [
            {
                "number": 1,
                "report_sha256": "c" * 64,
                "blockers": ["SYNTHETIC"],
                "status": "INCONCLUSIVE",
                "issues": [],
                "worsened": [],
            }
        ],
    }
    signature = sha(encode(queue) + b"\n")
    binding = {
        "kind": "offline_binding_check_v1",
        "queue_sha256": signature,
        "batch_sha256": policy["batch_sha256"],
        "binding_sha256": policy["binding_sha256"],
        "status": "MISMATCH",
        "scope": queue["scope"],
        "dataset": queue["dataset"],
        "queue_status": queue["status"],
        "defense_verdict": None,
        "incomplete": True,
        "cases": [{"number": 1, "mismatches": ["ASSET_PATH"], "unknown": ["OBSERVATION_HELD"]}],
    }
    return policy, {
        "kind": "offline_publication_v1",
        "queue": queue,
        "binding": binding,
        "defense_verdict": None,
    }


def test_synthetic_notice_oracle_distinguishes_both_events_and_preserves_case():
    from tools import offline_soak as pilot

    policy, report = baseline()
    alerts = pilot.expected_alerts(policy, report)
    assert [(a["case_number"], a["category"]) for a, _ in alerts] == [
        (1, "REGISTER_MISMATCH"),
        (1, "EVIDENCE_GAP"),
    ]
    for row, raw in alerts:
        assert row["alert_id"] == sha(raw) and raw.endswith(b"\n")
    assert json.loads(alerts[1][1])["reasons"] == ["OBSERVATION_HELD", "SYNTHETIC"]


@pytest.mark.parametrize("key", ["queue_sha256", "batch_sha256", "binding_sha256", "dataset"])
def test_wrong_job_binding_never_calibrates(key):
    from tools import offline_soak as pilot

    policy, report = baseline()
    report["binding"][key] = "0" * 64
    with pytest.raises(pilot.Rejected):
        pilot.expected_alerts(policy, report)


@pytest.mark.parametrize("change", ["replace", "mode", "extra", "missing", "link", "body"])
def test_audit_detects_changes_even_when_summary_says_reused(tmp_path, change):
    from tools import offline_soak as pilot

    body = b"notice\n"
    name = sha(body) + ".json"
    path = tmp_path / name
    path.write_bytes(body)
    path.chmod(0o600)
    wanted = {name: sha(body)}
    stamps = pilot.inventory(tmp_path, wanted)
    if change == "replace":
        other = tmp_path / "next"
        other.write_bytes(body)
        other.chmod(0o600)
        other.replace(path)
    elif change == "mode":
        path.chmod(0o644)
    elif change == "extra":
        (tmp_path / ".pending-test").touch()
    elif change == "missing":
        path.unlink()
    elif change == "link":
        path.unlink()
        path.symlink_to("absent")
    else:
        path.write_bytes(b"notice ")
    with pytest.raises(pilot.Rejected):
        pilot.inventory(tmp_path, wanted, stamps)


def test_shared_notice_counted_once_and_case_numbers_remain_local():
    from tools import offline_soak as pilot

    row = {"alert_id": "a" * 64, "category": "EVIDENCE_GAP", "case_number": 1}
    earlier = set()
    first = pilot.transitions([row], earlier)
    second = pilot.transitions([{**row, "case_number": 2}], earlier)
    assert first == [dict(row, state="PUBLISHED")]
    assert second == [dict(row, case_number=2, state="REUSED")]
    assert earlier == {row["alert_id"]}


def test_audit_order_file_set_and_trailing_lf_are_bound(tmp_path):
    from tools import offline_soak as pilot

    hashes = [pilot.receipt(tmp_path, f"{i:03d}.json", {"run": i}) for i in range(3)]
    expected = [sha(encode({"run": i}) + b"\n") for i in range(3)]
    assert hashes == expected
    assert pilot.verify_audit(tmp_path, hashes, 2) == sha(encode(expected))
    with pytest.raises(pilot.Rejected):
        pilot.verify_audit(tmp_path, hashes, 3)
    with pytest.raises(pilot.Rejected):
        pilot.verify_audit(tmp_path, hashes[::-1], 2)
    (tmp_path / "002.json").write_bytes(encode({"run": 2}))
    with pytest.raises(pilot.Rejected):
        pilot.verify_audit(tmp_path, hashes, 2)
    with pytest.raises(FileExistsError):
        pilot.receipt(tmp_path, "002.json", {})


@pytest.mark.parametrize("bad", ["duplicate", "missing", "wrong_case", "wrong_count"])
def test_round_rejects_even_one_inconsistent_shared_event(bad):
    from tools import offline_soak as pilot

    aid = "f" * 64
    ref = {"case_number": 1, "category": "EVIDENCE_GAP", "alert_id": aid}
    rows = [{"alerts": [ref]}, {"alerts": [{**ref, "case_number": 3}]}]
    alerts = {aid + ".json": aid}
    report = {
        "jobs": [
            {"alerts": [{**ref, "state": "PUBLISHED"}]},
            {"alerts": [{**ref, "state": "REUSED", "case_number": 3}]},
        ],
        "alert_counts": {"distinct": 1, "published": 1, "reused": 0, "failed": 0},
    }
    pilot.check_round(report, rows, alerts, True)
    with pytest.raises(pilot.Rejected):
        pilot.check_round(report, rows, alerts, False)
    last = report["jobs"][1]["alerts"]
    if bad == "duplicate":
        last[0]["state"] = "PUBLISHED"
    elif bad == "missing":
        last.clear()
    elif bad == "wrong_case":
        last[0]["case_number"] = 1
    else:
        report["alert_counts"]["reused"] = 1
    with pytest.raises(pilot.Rejected):
        pilot.check_round(report, rows, alerts, True)


def test_diagnostic_exit_and_pilot_status_are_not_interchangeable():
    from tools import offline_soak as pilot

    data = {
        "scope": "SYNTHETIC_REGRESSION_ONLY",
        "dataset": "SYNTHETIC",
        "checks": 1,
        "started_at_ms": 100,
        "checked_at_ms": 100,
        "kind": "offline_alert_run_v1",
        "incomplete": True,
        "defense_verdict": None,
        "schedule_sha256": "b" * 64,
        "jobs": [{"exit": 3}, {"exit": 1}],
    }
    for rc in (0, 2, 3):
        with pytest.raises(pilot.Rejected):
            pilot.check_run(data, rc, data["kind"], data["schedule_sha256"], 2)
    pilot.check_run(data, 1, data["kind"], data["schedule_sha256"], 2)
    for key, value in (
        ("checks", True),
        ("started_at_ms", 100.0),
        ("checked_at_ms", 100.0),
        ("checked_at_ms", 101),
    ):
        with pytest.raises(pilot.Rejected, match="SUMMARY"):
            pilot.check_run({**data, key: value}, 1, data["kind"], data["schedule_sha256"], 2)
    data["jobs"][1]["exit"] = 3
    pilot.check_run(data, 3, data["kind"], data["schedule_sha256"], 2)
    data["defense_verdict"] = "PASSED"
    with pytest.raises(pilot.Rejected):
        pilot.check_run(data, 3, data["kind"], data["schedule_sha256"], 2)


def test_cli_reaps_only_its_own_child_and_measures_peak_rss(tmp_path):
    from tools import offline_soak as pilot

    command = [sys.executable, "-I", "-S", "-c", 'print("{}"); raise SystemExit(3)']
    report, exit_code, elapsed, rss = pilot.invoke(command, tmp_path, tmp_path)
    assert report == {} and exit_code == 3 and elapsed > 0 and rss > 0
    with pytest.raises(pilot.Rejected, match="CLI"):
        pilot.invoke([*command[:-1], "raise SystemExit(0)"], tmp_path, tmp_path)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("channel", ["closed", "broken_pipe", "short_write"])
def test_output_failure_takes_priority_over_budget(channel, tmp_path, monkeypatch, capsys):
    from tools import offline_soak as pilot

    monkeypatch.setattr(pilot, "preflight", lambda _: [])
    monkeypatch.setattr(pilot, "rehearse", lambda *_: {"exceeded": ["P95"]})
    args = arguments(tmp_path, "a" * 64, tmp_path / "audit")
    read_fd, write_fd = os.pipe()
    os.close(read_fd)
    with os.fdopen(write_fd, "wb", buffering=0) as pipe, monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", None if channel == "closed" else pipe)
        if channel == "short_write":
            patch.setattr(os, "write", lambda fd, line: len(line) - 1)
        rc = pilot.main(args)
    assert rc == 2
    assert capsys.readouterr().err == "Offline rehearsal rejected: OUTPUT.\n"


@pytest.mark.parametrize("drift", ["omitted", "reordered", "changed_pin", "link"])
def test_cold_queue_is_checked_against_approved_case_order(tmp_path, drift):
    from tools import offline_soak as pilot

    pins = ["a" * 64, "b" * 64]
    raw = encode({"kind": "offline_review_batch_v1", "dataset": "SYNTHETIC", "trust_sha256": pins})
    slot = tmp_path / "slot-001"
    slot.mkdir()
    manifest = slot / "review.json"
    manifest.write_bytes(raw)
    cases = [{"trust_sha256": key} for key in pins]
    pilot.check_manifest(slot, sha(raw), cases)
    if drift == "omitted":
        cases.pop()
    elif drift == "reordered":
        cases.reverse()
    elif drift == "changed_pin":
        manifest.write_bytes(raw + b"\n")
    else:
        manifest.rename(slot / "copy")
        manifest.symlink_to("copy")
    with pytest.raises(pilot.Rejected, match="MANIFEST"):
        pilot.check_manifest(slot, sha(raw), cases)


def test_invoke_times_out_and_reaps_only_its_child(tmp_path, monkeypatch):
    from tools import offline_soak as pilot

    # Leave an exited sibling available to catch accidental wait-any-child calls.
    cmd = [sys.executable, "-I", "-S", "-c"]
    with subprocess.Popen([*cmd, "raise SystemExit(7)"]) as sibling:
        os.waitid(os.P_PID, sibling.pid, os.WEXITED | os.WNOWAIT)
        children = []
        spawn = subprocess.Popen

        def record(*args, **kwargs):
            child = spawn(*args, **kwargs)
            children.append(child)
            return child

        monkeypatch.setattr(subprocess, "Popen", record)
        monkeypatch.setattr(pilot, "CLI_TIMEOUT_MS", 50)
        with pytest.raises(pilot.Rejected, match="TIMEOUT"):
            pilot.invoke([*cmd, "import time; time.sleep(2)"], tmp_path, tmp_path)
        (child,) = children
        assert child.returncode < 0
        with pytest.raises(ChildProcessError):
            os.waitpid(child.pid, os.WNOHANG)
        assert os.waitid(os.P_PID, sibling.pid, os.WEXITED | os.WNOWAIT).si_status == 7
        assert sibling.wait() == 7
