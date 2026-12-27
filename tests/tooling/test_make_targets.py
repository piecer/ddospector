"""Canonical target coverage without executing the printed workloads."""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def dry_run(target):
    result = subprocess.run(
        ["/usr/bin/make", "--no-print-directory", "--dry-run", target],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
        env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
    )
    return result.stdout


def test_canonical_test_includes_tooling_and_retains_existing_suites():
    commands = dry_run("test")
    assert "pytest tests/tooling -q" in commands
    assert "pytest tests/api -q" in commands
    assert "pytest tests/runs -q" in commands
    assert "npm --prefix web test" in commands


def test_tooling_can_be_run_without_database_suite():
    commands = dry_run("test-tooling")
    assert "pytest tests/tooling -q" in commands
    assert "pytest tests/runs" not in commands


def test_canonical_lint_includes_tooling():
    commands = dry_run("lint")
    ruff = next(line for line in commands.splitlines() if "ruff check" in line)
    assert "tests/tooling" in ruff.split()
    assert {"src", "tests/api", "tests/runs", "tools"} <= set(ruff.split())


def test_default_worker_requires_an_explicit_run_id():
    # Check the whole expansion: a second command could start the automatic worker.
    makefile = (ROOT / "Makefile").read_text()
    assert "worker-once: export RUN_ID := $(RUN_ID)" in makefile.splitlines()
    expected = '.venv/bin/python -m ddospector.runs.worker --run-id "$RUN_ID"'
    for target in ("worker", "worker-once"):
        assert dry_run(target).splitlines() == [expected], target


def test_phase1_target_collects_scoped_tests_without_fault_campaign():
    result = subprocess.run(
        ["/usr/bin/make", "--no-print-directory", "--dry-run", "test-phase1"],
        cwd=ROOT, capture_output=True, text=True, timeout=5,
        env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
    )
    assert result.returncode == 0, result.stderr
    names = ("test_supervised_worker.py", "test_phase1_postgres.py", "test_offline_failures.py")
    for name in names:
        assert name in result.stdout
    assert "test_worker_lifecycle.py" not in result.stdout
