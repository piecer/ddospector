"""Scoped I1 application child launch; I0 guards and protocol are unchanged."""

import hashlib
import json
import sys
from pathlib import Path

from tools import s02_harness as h

ROOT = Path(__file__).resolve().parents[2]
ADMISSION_PROBES = {
    "capture": "tests/runs/offline_capture_probe.py",
    "append": "tests/runs/offline_snapshot_probe.py",
    "recovery": "tests/runs/offline_replay_probe.py",
}


def application_sources(case):
    paths = {str(p.relative_to(ROOT)) for p in (ROOT / "src").rglob("*.py")}
    family = case.partition("-")[0]
    if family in ADMISSION_PROBES:
        # A03/A04 share the fixture and seed, but execute different helpers.
        paths.update((
            "Makefile",
            "pyproject.toml",
            "uv.lock",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
            "tests/api/scenario_producer.py",
            "tests/runs/conftest.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/phase1_probe.py",
            "tests/runs/test_offline_repository.py",
            "tools/s02_harness.py",
            ADMISSION_PROBES[family],
        ))
    return {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in sorted(paths)}


def application_probe(owner, case):
    owner.check_work()
    owner.revalidate()
    assert owner.ready
    output = owner.directory / ("application-" + case)
    output.mkdir()
    handoff = {
        "root": str(ROOT),
        "prefix": str(ROOT / ".venv"),
        "python": str(ROOT / ".venv/bin/python"),
        "owner": owner.owner_process,
        "socket": str(owner.socket),
        "socket_root": str(owner.socket.parent.parent),
        "output": str(output),
        "case": case,
        "source": application_sources(case),
    }
    if case in {"release-clean", "release-mixed"}:
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_capture_probe.py",
            "tests/runs/offline_release_probe.py",
            "tests/runs/release_readback.py",
            "tests/runs/test_offline_release.py",
            "tests/runs/conftest.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/normal_wire.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    if case == "client-wire":
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_client_probe.py",
            "tests/runs/test_offline_client_wire.py",
            "tests/runs/offline_replay_probe.py",
            "tests/runs/offline_manifest_probe.py",
            "tests/runs/manifest_cases.py",
            "tests/runs/http_producer_probe.py",
            "tests/runs/http_atomic_probe.py",
            "tests/runs/http_state_probe.py",
            "tests/runs/http_terminal_probe.py",
            "tests/runs/offline_durability_probe.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    if case.startswith("manifest-"):
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_manifest_probe.py",
            "tests/runs/manifest_cases.py",
            "tests/runs/test_offline_worker_manifest.py",
            "tests/runs/http_producer_probe.py",
            "tests/runs/offline_durability_probe.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    if case.startswith("integrity-"):
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_integrity_probe.py",
            "tests/runs/offline_records_probe.py",
            "tests/runs/offline_disposal_probe.py",
            "tests/runs/offline_worker_disposal_probe.py",
            "tests/runs/test_offline_integrity.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    if case.startswith("capacity-"):
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_capacity_probe.py",
            "tests/runs/offline_custody_probe.py",
            "tests/runs/offline_size_probe.py",
            "tests/runs/offline_replay_probe.py",
            "tests/runs/test_offline_capacity.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    if case.startswith("preserve-"):
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_preservation_probe.py",
            "tests/runs/s01_legacy.py",
            "tests/runs/offline_capture_probe.py",
            "tests/runs/test_offline_preservation.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    if case.startswith("durability-"):
        for name in (
            "tests/api/scenario_producer.py",
            "tests/runs/offline_fixtures.py",
            "tests/runs/offline_probe.py",
            "tests/runs/offline_durability_probe.py",
            "tests/runs/test_offline_repository.py",
            "tests/runs/http_producer_probe.py",
            "tests/runs/lease_recovery_probe.py",
            "tests/runs/phase1_probe.py",
            "tools/s02_harness.py",
            "src/aiddos/runs/migrations/001_offline_runs.sql",
        ):
            handoff["source"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
        if case != "durability-create":
            origin = owner.directory / "application-durability-create/handoff.json"
            original = json.loads(origin.read_bytes())["source"]
            assert handoff["source"] == original, "durability source changed"
    receipt = output / "handoff.json"
    payload = (json.dumps(handoff, indent=2) + "\n").encode()
    receipt.write_bytes(payload)
    assert Path(sys.prefix) == ROOT / ".venv"
    observations = []
    result = h.run_child(
        [str(ROOT / ".venv/bin/python"), str(ROOT / "tests/runs/offline_probe.py"), str(receipt)],
        output,
        60,
        observations.append,
    )
    (output / "launch.json").write_text(
        json.dumps(
            {
                "observations": observations,
                "actual_exit": result.code,
                "timed_out": result.timed_out,
                "stderr_sha256": hashlib.sha256(result.stderr.encode()).hexdigest(),
                "stderr_bytes": len(result.stderr.encode()),
                "stdout": result.stdout,
            },
            indent=2,
        )
        + "\n"
    )
    # Public diagnostics only. Driver messages stay out of pytest tracebacks.
    assert not result.timed_out, "APPLICATION_PROBE_TIMEOUT"
    assert result.code == 0, f"APPLICATION_PROBE_FAILED: {output}"
    if case in {"release-clean", "release-mixed"}:
        # Never persist driver messages. A single exact line must account for
        # all non-warning bytes, including after the second shutdown call.
        raw = result.stderr.encode()
        lines = [line for line in raw.splitlines(keepends=True) if line != h.WARNING]
        if lines != [(output / "shutdown.json").read_bytes() + b"\n"]:
            raise AssertionError("RELEASE_DRAIN_DIAGNOSTIC_MISMATCH")
        (output / "diagnostic.jsonl").write_bytes(lines[0])
    report = json.loads((output / "result.json").read_text())
    if case.partition("-")[0] in ADMISSION_PROBES:
        # Compare with the bytes sent, not just two files left by the child.
        assert receipt.read_bytes() == payload, "ADMISSION_HANDOFF_CHANGED"
        assert report["handoff_sha256"] == hashlib.sha256(payload).hexdigest()
        assert handoff["source"] == application_sources(case), "ADMISSION_SOURCE_CHANGED"
    return report
