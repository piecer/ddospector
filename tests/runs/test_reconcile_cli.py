"""Operator recovery is exact, compare-and-set, and diagnostic-safe."""

import json

import pytest

from aiddos.runs import reconcile, transitions

RUN_ID = "b81c0a84-4c4a-441f-a969-afd548e700d0"


def test_recovery_action_matches_worker_precedence():
    from datetime import UTC, datetime, timedelta

    now = datetime.now(UTC)
    past = now - timedelta(seconds=1)
    future = now + timedelta(seconds=1)
    assert transitions._recovery_action("CANCEL_REQUESTED", 1, past, past, now) == "CANCELLED"
    assert transitions._recovery_action("QUEUED", 0, past, None, now) == "TIMED_OUT"
    assert transitions._recovery_action("RUNNING", 1, future, past, now) == "REQUEUED"
    assert transitions._recovery_action("RUNNING", 3, future, past, now) == "FAILED"
    assert transitions._recovery_action("RUNNING", 1, future, future, now) is None


@pytest.mark.parametrize("value", ["-1", "01", "x"])
def test_generation_rejects_noncanonical_values(value):
    with pytest.raises(SystemExit):
        reconcile.parser().parse_args(
            [
                "reconcile",
                "--run-id",
                RUN_ID,
                "--expected-state",
                "RUNNING",
                "--expected-generation",
                value,
            ]
        )


def test_main_emits_canonical_safe_result(monkeypatch, capsys):
    async def inspected(command, **kwargs):
        assert command == "inspect"
        assert kwargs == {
            "run_id": RUN_ID,
            "expected_state": None,
            "expected_generation": None,
        }
        return {"status": "INSPECTED", "run_id": RUN_ID, "eligible_action": None}

    monkeypatch.setattr(reconcile, "run", inspected)
    assert reconcile.main(["inspect", "--run-id", RUN_ID]) == 0
    assert json.loads(capsys.readouterr().out) == {
        "eligible_action": None,
        "run_id": RUN_ID,
        "schema_version": 1,
        "status": "INSPECTED",
    }


def test_main_reports_busy_without_repository_details(monkeypatch, capsys):
    async def busy(*args, **kwargs):
        raise reconcile.Busy()

    monkeypatch.setattr(reconcile, "run", busy)
    assert reconcile.main(["inspect", "--run-id", RUN_ID]) == 75
    assert json.loads(capsys.readouterr().out) == {"schema_version": 1, "status": "BUSY"}
