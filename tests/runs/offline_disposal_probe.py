"""A15: controlled API cleanup errors on a real, test-owned PostgreSQL connection."""

import asyncio
import time
from unittest.mock import patch
from uuid import uuid4

import httpx2
import psycopg
from lease_recovery_probe import snapshot
from psycopg.transaction import AsyncTransaction

from aiddos.runs import repository
from aiddos.runs.lifetime import manager
from tests.api.scenario_producer import canonical

RUNS = "/api/v1/offline-runs"


async def _observe(client, db, value, abort, closed):
    owner = manager()
    baseline = snapshot(db)
    assert not owner.operations and list(map(len, baseline)) == [0, 0, 0, 0, 1]
    ready, decide = asyncio.Event(), asyncio.Event()
    retiring, release = asyncio.Event(), asyncio.Event()
    connections, attempts, operations = [], [], []
    connect = psycopg.AsyncConnection.connect
    commit = repository.commit
    exit_tx = AsyncTransaction.__aexit__
    close = psycopg.AsyncConnection.close

    async def acquire(*args, **kwargs):
        handle = await connect(*args, **kwargs)
        connections.append(handle)
        return handle

    async def before_commit(op, *, mutation=False):
        if mutation:
            operations.append(op)
            # Observe real, uncommitted registration on the writer before deciding.
            assert await op.execute(
                "SELECT i.request_id FROM aiddos_runs_v1.inputs i "
                "JOIN aiddos_runs_v1.jobs j USING(run_id) "
                "JOIN aiddos_runs_v1.events e USING(run_id) "
                "CROSS JOIN aiddos_runs_v1.quota WHERE retained_count=1 AND seq=1"
            ) == [(request_id,)]
            ready.set()
            await asyncio.wait_for(decide.wait(), 3)
            if abort:
                raise psycopg.errors.LockNotAvailable("private abort fixture")
        await commit(op, mutation=mutation)

    async def rollback(tx, typ, exc, tb):
        if typ is None:
            return await exit_tx(tx, typ, exc, tb)
        attempts.append(("rollback", tx.connection))
        # The real rollback finishes first, so idle-in-transaction timeout cannot
        # masquerade as disposal while we delay the driver's return.
        await exit_tx(tx, typ, exc, tb)
        retiring.set()
        await asyncio.wait_for(release.wait(), 6)
        raise OSError("private rollback fixture")

    async def dispose(handle):
        attempts.append(("close", handle))
        retiring.set()
        await asyncio.wait_for(release.wait(), 6)
        if closed:
            await close(handle)
        raise OSError("private close fixture")

    request_id = uuid4()
    payload = {**value, "request_id": str(request_id)}
    with (
        patch.object(psycopg.AsyncConnection, "connect", acquire),
        patch.object(repository, "commit", before_commit),
        patch.object(AsyncTransaction, "__aexit__", rollback),
        patch.object(psycopg.AsyncConnection, "close", dispose),
    ):
        pending = asyncio.create_task(client.post(RUNS, json=payload))
        try:
            await asyncio.wait_for(ready.wait(), 4)
            (op,) = operations
            (handle,) = connections
            assert handle is op.connection and handle.info.backend_pid != db.info.backend_pid
            assert not pending.done() and snapshot(db) == baseline
            decide.set()
            response = await asyncio.wait_for(asyncio.shield(pending), 3)
            await asyncio.wait_for(retiring.wait(), 2)
            assert response.headers["cache-control"] == "no-store"
            assert op.commit_issued is not abort
            primary = op.primary
            observed = snapshot(db)
            if abort:
                assert op.primary.sqlstate == "55P03" and observed == baseline
                assert response.status_code == 429 and response.content == canonical(
                    {"code": "RUN_BUSY", "message": "Offline run storage admission is busy."}
                )
            else:
                assert op.primary is None and response.status_code == 202
                assert list(map(len, observed)) == [1, 1, 1, 0, 1]
                assert observed[0][0][1] == request_id and observed[0][0][3] == canonical(payload)
                assert observed[1][0][1] == "QUEUED"
                assert observed[0][0][0] == observed[1][0][0] == observed[2][0][0]
                assert response.json()["run"]["id"] == str(observed[0][0][0])
            held = [("rollback" if abort else "close", handle)]
            occupancy = [len(owner.operations)]
            start = time.monotonic()
            for delay in (0, 1.1):
                await asyncio.sleep(delay)
                assert owner.operations == {op} and op.cleanup_pending and not op.coordinator.done()
                assert attempts == held and not handle.closed and snapshot(db) == observed
            grace = round((time.monotonic() - start) * 1000, 3)
            record = op.cleanup_observation
            assert record.outcome == "STILL_HELD" and record.observed_ns >= record.deadline_ns
            assert not op.coordinator.cancelling()
            occupancy.append(len(owner.operations))
        finally:
            decide.set()
            release.set()
            await asyncio.gather(pending, return_exceptions=True)
            for operation in operations:
                await asyncio.wait_for(asyncio.shield(operation.coordinator), 3)
        occupancy.append(len(owner.operations))
        assert op.primary is primary and op.cleanup_observation is record
        assert (op.primary.sqlstate if abort else op.primary) == ("55P03" if abort else None)
        assert handle.closed is closed and op.settled() is closed
        assert op.close_attempted and not op.cleanup_pending
        assert owner.operations == (set() if closed else {op})
        assert attempts == ([("rollback", handle)] if abort else []) + [("close", handle)]
        assert connections == [handle] and operations == [op]
        assert snapshot(db) == observed
        try:
            await owner.shutdown()
        except RuntimeError as exc:
            assert not closed and str(exc) == "S02_DRAIN_INCOMPLETE"
        else:
            assert closed
        first = dict(owner.drain_result)
        denied = await client.get(RUNS)
        assert denied.status_code == 503 and denied.content == canonical(
            {"code": "RUN_DB_UNAVAILABLE", "message": "Offline run storage is unavailable."}
        )
        assert connections == [handle] and sum(name == "close" for name, _ in attempts) == 1
        assert manager() is owner and snapshot(db) == observed
        assert op.primary is primary
        return {
            "status": response.status_code,
            "primary": op.primary.sqlstate if abort else None,
            "attempts": [name for name, _ in attempts],
            "secondary": op.disposal.copy(),
            "occupancy": occupancy,
            "grace_ms": grace,
            "quota": list(observed[4][0][1:]),
            "drain": first,
        }


async def observe(app, db, value, mode):
    phase, disposition = mode.split("-")
    assert phase in {"abort", "commit"} and disposition in {"open", "closed"}
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://localhost", trust_env=False
    ) as client:
        return await _observe(client, db, value, phase == "abort", disposition == "closed")
