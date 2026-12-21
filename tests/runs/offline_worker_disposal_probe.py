"""A15: two real CLI refusals plus socket-free supervised coordinator controls."""

import asyncio
import atexit
import json
import sys
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

import psycopg
from lease_recovery_probe import h, invoke, snapshot, supervised_child

from tests.api.scenario_producer import canonical


def _model(directory, case, selected):
    # Only this disposable subprocess sees the model. It has no database socket.
    from aiddos.runs import worker

    def mark(action):
        with (directory / (case + ".trace")).open("a") as trace:
            trace.write(action + "\n")

    # SystemExit(75) skips the return marker too, but still runs atexit callbacks.
    atexit.register(mark, "atexit")

    class Handle:
        closed = False

        async def __aexit__(self, typ, error, tb):
            mark("rollback")
            assert typ is not None
            if case != "unexpected":
                raise OSError("private rollback fixture")

        async def close(self):
            mark("close")
            self.closed = case != "unconfirmed"
            if case != "unexpected":
                raise OSError("private close fixture")

    async def acquire(owner, pg, kwargs):
        mark("connect")
        owner.connection = Handle()

    async def ready(execute):
        pass

    async def claim(owner, *, run_id):
        mark("claim")
        assert run_id == selected
        owner.transaction = owner.connection
        if case == "unexpected":
            raise ValueError("private repository fixture")
        raise psycopg.errors.LockNotAvailable("private primary fixture")

    with (
        patch.object(worker, "parameters", return_value={"host": str(directory)}),
        patch.object(worker, "driver", return_value=object()),
        patch.object(worker.ConnectionOwner, "acquire", acquire),
        patch.object(worker.schema, "settings", ready),
        patch.object(worker.schema, "ready", ready),
        patch.object(worker.transitions, "claim", claim),
    ):
        code = asyncio.run(worker.run(run_id=selected))
        mark("returned")  # An unconfirmed handle must force process exit before this line.
        return code


def _diagnostic(directory, label, code, phase, primary, rollback, close):
    raw = (directory / (label + ".stderr")).read_bytes()
    assert len(raw) <= 4096
    while raw.startswith(h.WARNING):
        raw = raw[len(h.WARNING) :]
    expected = {
        "schema_version": 1,
        "kind": "worker_repository_failure",
        "phase": phase,
        "primary": primary,
        "rollback": rollback,
        "close": close,
        "work": "QUIESCENT",
        "outcome": f"EXIT{code}",
    }
    assert len(raw) <= 512 and raw == canonical(expected) + b"\n"
    stdout = (directory / (label + ".stdout")).read_bytes()
    if phase == "CONNECT":
        assert not stdout
    else:
        ready = h.closed_json(stdout, 256)
        instance = UUID(ready["worker_instance"])
        assert instance.version == 4
        record = {"schema_version": 1, "worker_instance": str(instance), "status": "ready"}
        assert stdout == canonical(record) + b"\n"
    receipt = json.loads((directory / (label + "-exit.json")).read_bytes())
    assert receipt["absent"] and not receipt["timed_out"] and receipt["code"] == code
    return [primary, rollback, close, code]


def supervised(data, db, client, run_id):
    from offline_records_probe import CORRUPT, RUNS

    directory = Path(data["output"])
    original = snapshot(db)
    args = [sys.executable, "-m", "ddospector.runs.worker", "--run-id", run_id]
    with supervised_child(directory, "unconfigured", args) as process:
        refused = process.wait(timeout=6)
    assert refused == 78 and snapshot(db) == original
    _diagnostic(
        directory,
        "unconfigured",
        refused,
        "CONNECT",
        "CONFIG_REFUSED",
        "NOT_NEEDED",
        "NOT_ACQUIRED",
    )
    # Valid primitive values, inconsistent with the queued job. No repair attempt.
    assert original[4] == [(True, 1, 1, 0, 65536)]
    db.execute("UPDATE aiddos_runs_v1.quota SET unfinished_count=0")
    damaged = snapshot(db)
    assert damaged[:4] == original[:4] and damaged[4] == [(True, 1, 0, 0, 65536)]
    corrupt = invoke(data, run_id, "corrupt")
    assert corrupt == 75 and snapshot(db) == damaged
    _diagnostic(directory, "corrupt", corrupt, "CLAIM", "REPOSITORY_CORRUPT", "OK", "CLOSED")
    path = RUNS + "/" + run_id
    read = client.get(path)
    assert read.status_code == 503 and read.content == CORRUPT and snapshot(db) == damaged
    cancel = client.post(path + "/cancel", json={})
    assert cancel.status_code == 503 and cancel.content == CORRUPT
    assert snapshot(db) == damaged

    models = {}
    for case, primary, rollback, close in (
        ("resolved", "LOCK_NOT_AVAILABLE", "FAILED", "FAILED_CLOSED"),
        ("unconfirmed", "LOCK_NOT_AVAILABLE", "FAILED", "FAILED_UNCONFIRMED"),
        ("unexpected", "REPOSITORY_UNEXPECTED", "OK", "CLOSED"),
    ):
        argv = [sys.executable, str(Path(__file__)), str(directory), case, run_id]
        with supervised_child(directory, case, argv) as process:
            code = process.wait(timeout=6)
        assert code == 75
        models[case] = _diagnostic(directory, case, code, "CLAIM", primary, rollback, close)
        actions = ["connect", "claim", "rollback", "close"]
        if case != "unconfirmed":
            actions.extend(("returned", "atexit"))
        assert (directory / (case + ".trace")).read_text().splitlines() == actions
    return {
        "refusals": {"unconfigured": refused, "corrupt": corrupt},
        "models": models,
        "unchanged": snapshot(db) == damaged,
    }


if __name__ == "__main__":
    raise SystemExit(_model(Path(sys.argv[1]), sys.argv[2], sys.argv[3]))
