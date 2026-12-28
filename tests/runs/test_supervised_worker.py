"""Supervised entrypoint contracts; no database or external network in these tests."""

import asyncio
import fcntl
import json
import os
import sys
from uuid import uuid4

import psycopg
import pytest

from aiddos.runs import worker
from aiddos.runs.worker_connection import ConnectionOwner, classify, classify_supervised


@pytest.mark.parametrize("state,before", [
    ("08007", "CONNECTION_FAILURE"), ("40003", "REPOSITORY_UNEXPECTED"),
    ("08006", "CONNECTION_FAILURE"), ("57P01", "CONNECTION_FAILURE"),
    ("57P02", "REPOSITORY_UNEXPECTED"), ("57P04", "REPOSITORY_UNEXPECTED"),
    ("57P05", "REPOSITORY_UNEXPECTED"), ("08P01", "CONNECTION_FAILURE"),
])
def test_ambiguous_driver_error_requires_a_commit_attempt(state, before):
    owner = ConnectionOwner()
    error = psycopg.errors.lookup(state)("fixture")
    assert classify_supervised(error, owner) == classify(error, owner) == before
    owner.commit_issued = True
    assert classify_supervised(error, owner) == "COMMIT_UNCERTAIN"
    assert classify(error, owner) == "COMMIT_UNCERTAIN"


@pytest.mark.parametrize("state,expected", [
    ("55P03", "LOCK_NOT_AVAILABLE"), ("40P01", "DEADLOCK_DETECTED"),
    ("40001", "SERIALIZATION_FAILURE"), ("57014", "QUERY_CANCELED"),
    ("23505", "REPOSITORY_UNEXPECTED"),
])
def test_definitive_abort_does_not_become_uncertain(state, expected):
    owner = ConnectionOwner()
    owner.commit_issued = True
    error = psycopg.errors.lookup(state)("fixture")
    assert classify_supervised(error, owner) == classify(error, owner) == expected


@pytest.mark.parametrize("value", ["not-an-id", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", ""])
def test_invalid_selected_run_is_rejected_before_worker_entry(monkeypatch, value):
    entered = []

    async def run(**kwargs):
        entered.append(kwargs)
        return 0

    monkeypatch.setattr(worker, "run", run)
    monkeypatch.setattr(sys, "argv", ["worker", "--run-id", value])
    with pytest.raises(SystemExit) as refused:
        worker.main()
    assert refused.value.code == 2
    assert entered == []


def test_selected_run_id_is_forwarded_without_normalization(monkeypatch):
    run_id = "b81c0a84-4c4a-441f-a969-afd548e700d0"
    entered = []

    async def run(**kwargs):
        entered.append(kwargs)
        return 0

    monkeypatch.setattr(worker, "run", run)
    monkeypatch.setattr(sys, "argv", ["worker", "--run-id", run_id])
    assert worker.main() == 0
    assert entered == [{"run_id": run_id}]


@pytest.fixture
def coordinator_model(monkeypatch, tmp_path):
    """Control-flow model only; separate PostgreSQL tests prove real storage."""
    events = []

    class Connection:
        closed = False

        async def close(self):
            self.closed = True

    async def acquire(owner, pg, kwargs):
        events.append("connect")
        owner.connection = Connection()

    async def settings(execute):
        pass

    async def forbidden_recovery(owner):
        events.append("recovery")
        raise RuntimeError("automatic recovery must not run")

    async def no_claim(owner, **kwargs):
        events.append(("claim", kwargs))
        return None

    monkeypatch.setattr(worker, "parameters", lambda value: {"host": str(tmp_path)})
    monkeypatch.setattr(worker, "driver", lambda: object())
    monkeypatch.setattr(worker.ConnectionOwner, "acquire", acquire)
    monkeypatch.setattr(worker.schema, "settings", settings)
    monkeypatch.setattr(worker.schema, "ready", settings)
    monkeypatch.setattr(worker.transitions, "recover", forbidden_recovery)
    monkeypatch.setattr(worker.transitions, "claim", no_claim)
    return events


def test_selected_run_without_eligible_claim_exits_without_recovery(coordinator_model):
    run_id = "b81c0a84-4c4a-441f-a969-afd548e700d0"
    assert asyncio.run(worker.run(run_id=run_id)) == 69
    assert coordinator_model == ["connect", ("claim", {"run_id": run_id})]


def test_selected_run_completes_once_and_never_drains_queue(monkeypatch, coordinator_model):
    run_id = "b81c0a84-4c4a-441f-a969-afd548e700d0"
    calls = []

    async def claim(owner, **kwargs):
        calls.append(("claim", kwargs))
        if len(calls) > 1:
            raise RuntimeError("unexpected extra claim")
        return {"run_id": run_id}

    async def publish(owner, owned, step, result=None, **kwargs):
        calls.append(("publish", step))

    monkeypatch.setattr(worker.transitions, "claim", claim)
    monkeypatch.setattr(worker.transitions, "publish", publish)
    monkeypatch.setattr(worker.offline, "verify_claim", lambda owned, **kwargs: {})
    monkeypatch.setattr(worker.offline, "compile_manifest", lambda value, **kwargs: b"{}")
    assert asyncio.run(worker.run(run_id=run_id)) == 0
    assert coordinator_model == ["connect"]
    assert calls == [("claim", {"run_id": run_id}), ("publish", 1), ("publish", 2), ("publish", 3)]


@pytest.mark.parametrize("stopped_at", [1, 2, 3, "failure", "control"])
def test_non_success_never_claims_again(monkeypatch, coordinator_model, stopped_at):
    calls = []

    async def claim(owner, **kwargs):
        calls.append("claim")
        if calls.count("claim") > 1:
            raise RuntimeError("unexpected extra claim")
        return {"run_id": "b81c0a84-4c4a-441f-a969-afd548e700d0"}

    async def publish(owner, owned, step, result=None, **kwargs):
        calls.append(step)
        if step == 1 and stopped_at == "control":
            raise worker.ControlRequested()
        if step == stopped_at:
            return False

    def verify(owned, **kwargs):
        if stopped_at == "failure":
            raise ValueError("invalid snapshot")
        return {}

    monkeypatch.setattr(worker.transitions, "claim", claim)
    monkeypatch.setattr(worker.transitions, "publish", publish)
    monkeypatch.setattr(worker.offline, "verify_claim", verify)
    monkeypatch.setattr(worker.offline, "compile_manifest", lambda value, **kwargs: b"{}")
    assert asyncio.run(worker.run(run_id="b81c0a84-4c4a-441f-a969-afd548e700d0")) == 1
    assert calls.count("claim") == 1
    assert coordinator_model == ["connect"]


@pytest.mark.parametrize("state", ["40003", "08007", "57P02", "57P04", "57P05"])
@pytest.mark.parametrize("selected", [False, True], ids=["daemon", "supervised"])
def test_commit_outcome_binds_first_read_not_same_token_retry(
    monkeypatch, coordinator_model, capfd, state, selected,
):
    from aiddos.runs import repository

    run_id = str(uuid4())
    owners = []

    async def recover(owner):
        coordinator_model.append("recover")

    async def fail_commit():
        raise psycopg.errors.lookup(state)("private diagnostic")

    async def claim(owner, **kwargs):
        owners.append(owner)
        coordinator_model.append(("claim", kwargs))
        if len(owners) > 1:
            raise worker.Stopping()
        owner.affected = run_id
        await owner.call(fail_commit, commit=True)

    async def begin(owner, *, read):
        assert read and owner is not owners[0] and owners[0].connection.closed
        coordinator_model.append("read-only")

    async def lookup(owner, key):
        coordinator_model.append((owner.phase, key))
        return None

    async def commit(owner):
        coordinator_model.append("finish-read")

    monkeypatch.setattr(worker.transitions, "recover", recover)
    monkeypatch.setattr(worker.transitions, "claim", claim)
    monkeypatch.setattr(repository, "begin", begin)
    monkeypatch.setattr(repository, "lookup", lookup)
    monkeypatch.setattr(repository, "commit", commit)
    status = asyncio.run(worker.run(run_id=run_id if selected else None))
    if selected:
        assert status == 75
        assert coordinator_model == ["connect", ("claim", {"run_id": run_id})]
    else:
        assert status == 0
        assert coordinator_model == [
            "connect", "recover", ("claim", {}), "connect", "read-only",
            ("RECONCILE", run_id), "finish-read", "recover", ("claim", {}),
        ]
    diagnostic = json.loads(capfd.readouterr().err)
    assert diagnostic["phase"] == "CLAIM"
    assert diagnostic["primary"] == "COMMIT_UNCERTAIN"
    assert diagnostic["outcome"] == ("EXIT75" if selected else "RECONNECT")
    assert diagnostic["close"] == "CLOSED" and diagnostic["work"] == "QUIESCENT"


@pytest.mark.parametrize("state,issued,primary", [
    ("08007", False, "CONNECTION_FAILURE"),
    ("08007", True, "COMMIT_UNCERTAIN"),
    ("40003", False, "REPOSITORY_UNEXPECTED"),
    ("40003", True, "COMMIT_UNCERTAIN"),
    ("40001", True, "SERIALIZATION_FAILURE"),
])
def test_selected_claim_evidence_does_not_grant_a_second_attempt(
    monkeypatch, coordinator_model, capfd, state, issued, primary,
):
    # A coordinator model checks the selected exit, not the daemon or a database outcome.
    selected = str(uuid4())

    async def reject():
        raise psycopg.errors.lookup(state)("private driver detail")

    async def claim(owner, *, run_id):
        coordinator_model.append(("claim", run_id))
        if coordinator_model.count("connect") != 1:
            raise RuntimeError("unexpected reconnect")
        owner.affected = run_id
        await owner.call(reject, commit=issued)

    monkeypatch.setattr(worker.transitions, "claim", claim)
    assert asyncio.run(worker.run(run_id=selected)) == 75
    assert coordinator_model == ["connect", ("claim", selected)]
    raw = capfd.readouterr().err
    assert len(raw.encode()) <= 512 and len(raw.splitlines()) == 1
    assert json.loads(raw) == {
        "schema_version": 1,
        "kind": "worker_repository_failure",
        "phase": "CLAIM",
        "primary": primary,
        "rollback": "NOT_NEEDED",
        "close": "CLOSED",
        "work": "QUIESCENT",
        "outcome": "EXIT75",
    }


def test_repository_error_exits_without_reconnect(monkeypatch, coordinator_model):
    calls = []

    async def claim(owner, **kwargs):
        calls.append("claim")
        if len(calls) == 1:
            raise TimeoutError()
        raise RuntimeError("unexpected automatic retry")

    monkeypatch.setattr(worker.transitions, "claim", claim)
    assert asyncio.run(worker.run(run_id="b81c0a84-4c4a-441f-a969-afd548e700d0")) == 75
    assert calls == ["claim"]
    assert coordinator_model == ["connect"]


def test_stale_claim_is_not_retried(monkeypatch, coordinator_model):
    calls = []

    async def claim(owner, **kwargs):
        calls.append("claim")
        if len(calls) == 1:
            raise worker.transitions.StaleClaim()
        raise RuntimeError("unexpected extra claim")

    monkeypatch.setattr(worker.transitions, "claim", claim)
    assert asyncio.run(worker.run(run_id="b81c0a84-4c4a-441f-a969-afd548e700d0")) == 75
    assert calls == ["claim"]


def test_stop_is_not_reported_as_success(monkeypatch, coordinator_model):
    async def claim(owner, **kwargs):
        raise worker.Stopping()

    monkeypatch.setattr(worker.transitions, "claim", claim)
    assert asyncio.run(worker.run(run_id="b81c0a84-4c4a-441f-a969-afd548e700d0")) == 130


@pytest.mark.parametrize("held_mode", [fcntl.LOCK_EX, fcntl.LOCK_SH])
def test_busy_directory_refuses_before_database_connect(coordinator_model, tmp_path, held_mode):
    fd = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, held_mode | fcntl.LOCK_NB)
        assert asyncio.run(worker.run(run_id="b81c0a84-4c4a-441f-a969-afd548e700d0")) == 78
        assert coordinator_model == []
    finally:
        os.close(fd)


def test_supervised_holds_exclusive_directory_lock_through_driver_close(
    monkeypatch, coordinator_model, tmp_path
):
    observations = []

    class Connection:
        closed = False

        async def close(self):
            fd = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError:
                    observations.append("exclusive_through_close")
                else:
                    observations.append("unlocked_during_close")
            finally:
                os.close(fd)
            self.closed = True

    async def acquire(owner, pg, kwargs):
        owner.connection = Connection()

    monkeypatch.setattr(worker.ConnectionOwner, "acquire", acquire)
    assert asyncio.run(worker.run(run_id="b81c0a84-4c4a-441f-a969-afd548e700d0")) == 69
    assert observations == ["exclusive_through_close"]
    fd = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)

@pytest.mark.parametrize("selected", [False, True])
@pytest.mark.parametrize("rollback", ["ok", "transient", "permanent"])
def test_stale_disposition_respects_mode_and_one_retirement(
    monkeypatch, coordinator_model, capfd, selected, rollback,
):
    owners = []

    class Transaction:
        async def __aexit__(self, *args):
            coordinator_model.append("rollback")
            if rollback == "transient":
                raise psycopg.errors.lookup("08006")("private failure")
            if rollback == "permanent":
                raise ValueError("private failure")

    async def recover(owner):
        coordinator_model.append("recover")

    async def claim(owner, **kwargs):
        owners.append(owner)
        coordinator_model.append("claim")
        if len(owners) == 1:
            owner.transaction = Transaction()
            raise worker.transitions.StaleClaim()
        if owner is not owners[0]:
            assert owners[0].connection.closed
        raise worker.Stopping()

    monkeypatch.setattr(worker.transitions, "recover", recover)
    monkeypatch.setattr(worker.transitions, "claim", claim)
    result = asyncio.run(worker.run(run_id=str(uuid4()) if selected else None))
    resumes = not selected and rollback != "permanent"
    assert result == (0 if resumes else 75)
    expected = ["connect"] + ([] if selected else ["recover"]) + ["claim", "rollback"]
    if resumes:
        if rollback == "transient":
            expected.append("connect")
        expected.extend(["recover", "claim"])
        assert (owners[0] is owners[1]) == (rollback == "ok")
    assert coordinator_model == expected
    raw = capfd.readouterr().err
    if rollback == "ok":
        assert not raw
        return
    assert "private" not in raw and len(raw.encode()) <= 512
    record = json.loads(raw)
    assert record["primary"] == (
        "CONNECTION_FAILURE" if rollback == "transient" else "REPOSITORY_UNEXPECTED"
    )
    assert record["outcome"] == ("RECONNECT" if resumes else "EXIT75")
    assert record["close"] == "CLOSED" and record["rollback"] == "FAILED"


def test_uncertain_mutation_without_a_known_target_cannot_start_another_claim(
    monkeypatch, coordinator_model, capfd,
):
    async def claim(owner):
        coordinator_model.append("claim")
        if coordinator_model.count("claim") > 1:
            raise worker.Stopping()
        owner.commit_issued = True
        raise TimeoutError()

    async def recover(owner):
        coordinator_model.append("recover")

    monkeypatch.setattr(worker.transitions, "recover", recover)
    monkeypatch.setattr(worker.transitions, "claim", claim)
    assert asyncio.run(worker.run()) == 75
    assert coordinator_model == ["connect", "recover", "claim"]
    record = json.loads(capfd.readouterr().err)
    assert record["primary"] == "COMMIT_UNCERTAIN" and record["outcome"] == "EXIT75"

@pytest.mark.parametrize("args", [
    [], ["--auto"], ["--automatic", "--automatic"],
    ["--automatic", "--run-id", str(uuid4())],
    ["--run-id", str(uuid4()), "--run-id", str(uuid4())],
], ids=["omitted", "abbreviated", "duplicate-auto", "mixed", "duplicate-selected"])
def test_cli_rejects_implicit_or_ambiguous_work_before_entry(monkeypatch, args):
    async def forbidden(**kwargs):
        pytest.fail("unexpected worker entry")

    monkeypatch.setattr(worker, "run", forbidden)
    monkeypatch.setattr(sys, "argv", ["worker", *args])
    with pytest.raises(SystemExit) as refused:
        worker.main()
    assert refused.value.code == 2


def test_cli_explicit_automatic_selection_is_not_a_run_id(monkeypatch):
    entered = []

    async def observe(**kwargs):
        entered.append(kwargs)
        return 75

    monkeypatch.setattr(worker, "run", observe)
    monkeypatch.setattr(sys, "argv", ["worker", "--automatic"])
    assert worker.main() == 75
    assert entered == [{"run_id": None}]

@pytest.mark.parametrize("elapsed", [1.0, 1.01])
def test_shared_grace_must_confirm_retirement_before_deadline(
    monkeypatch, coordinator_model, capfd, elapsed,
):
    # Move only the coordinator's clock; keep asyncio and the real test runner untouched.
    from types import SimpleNamespace

    now = 0.0
    forced = []

    class Transaction:
        async def __aexit__(self, *args):
            nonlocal now
            now = 0.78
            raise psycopg.errors.lookup("08006")("temporary failure")

    async def recover(owner):
        coordinator_model.append("recover")

    async def claim(owner):
        coordinator_model.append("claim")
        if coordinator_model.count("claim") > 1:
            raise worker.Stopping()
        owner.transaction = Transaction()
        close = owner.connection.close

        async def late_close():
            nonlocal now
            await close()
            now = elapsed

        owner.connection.close = late_close
        raise worker.transitions.StaleClaim()

    def exit_worker(code):
        forced.append(code)
        raise worker.Watchdog()

    monkeypatch.setattr(worker, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(worker.os, "_exit", exit_worker)
    monkeypatch.setattr(worker.transitions, "recover", recover)
    monkeypatch.setattr(worker.transitions, "claim", claim)
    assert asyncio.run(worker.run()) == 75
    assert forced == [75]
    assert coordinator_model == ["connect", "recover", "claim"]
    report = json.loads(capfd.readouterr().err)
    assert report["primary"] == "CONNECTION_FAILURE"
    assert report["rollback"] == "FAILED" and report["outcome"] == "EXIT75"


def test_healthy_rollback_does_not_restore_a_closed_driver(
    monkeypatch, coordinator_model, capfd,
):
    owners = []

    async def claim(owner):
        owners.append(owner)
        if len(owners) == 1:
            owner.connection.closed = True
            raise worker.transitions.StaleClaim()
        raise worker.Stopping()

    async def recover(owner):
        coordinator_model.append("recover")

    monkeypatch.setattr(worker.transitions, "claim", claim)
    monkeypatch.setattr(worker.transitions, "recover", recover)
    assert asyncio.run(worker.run()) == 0
    assert coordinator_model == ["connect", "recover", "connect", "recover"]
    assert owners[0] is not owners[1]
    diagnostic = json.loads(capfd.readouterr().err)
    assert diagnostic["primary"] == "CONNECTION_FAILURE"
    assert diagnostic["outcome"] == "RECONNECT"


def test_readback_failure_preserves_target_until_success(monkeypatch, coordinator_model, capfd):
    from aiddos.runs import repository

    run_id = str(uuid4())
    reads = []

    async def claim(owner):
        coordinator_model.append("claim")
        if coordinator_model.count("claim") > 1:
            raise worker.Stopping()
        owner.affected = run_id
        owner.commit_issued = True
        raise TimeoutError()

    async def recover(owner):
        coordinator_model.append("recover")

    async def begin(owner, *, read):
        assert read

    async def lookup(owner, value):
        coordinator_model.append("lookup")
        reads.append(value)
        if len(reads) == 1:
            raise TimeoutError()

    async def commit(owner):
        coordinator_model.append("finished-read")

    monkeypatch.setattr(worker.transitions, "claim", claim)
    monkeypatch.setattr(worker.transitions, "recover", recover)
    monkeypatch.setattr(repository, "begin", begin)
    monkeypatch.setattr(repository, "lookup", lookup)
    monkeypatch.setattr(repository, "commit", commit)
    assert asyncio.run(worker.run()) == 0
    assert reads == [run_id, run_id]
    assert coordinator_model == [
        "connect", "recover", "claim", "connect", "lookup", "connect", "lookup",
        "finished-read", "recover", "claim",
    ]
    receipts = [json.loads(line) for line in capfd.readouterr().err.splitlines()]
    assert [r["phase"] for r in receipts] == ["CLAIM", "RECONCILE"]
    assert [r["primary"] for r in receipts] == ["COMMIT_UNCERTAIN", "CLIENT_TIMEOUT"]
