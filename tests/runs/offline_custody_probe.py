"""A11: exercise the real four-slot manager, delaying only owned work or cleanup."""

import asyncio
import threading
import time
from collections import Counter
from contextlib import contextmanager
from unittest.mock import patch
from uuid import uuid4

import psycopg
from lease_recovery_probe import snapshot
from psycopg.transaction import AsyncTransaction

from aiddos.runs import source
from aiddos.runs.lifetime import Operation, manager

RUNS = "/api/v1/offline-runs"


async def _until(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(0.005)


class Holds:
    def __init__(self, mode, keys):
        self.mode = mode
        self.owner = manager()
        self.releases = {}
        self.connected = []
        self.closes = []
        self.rollbacks = []
        self.started = {}
        self.gates = {key: threading.Event() for key in keys}
        self.finishing = False
        self.submissions = []
        self.statements = 0
        self.requests = []
        self.release_pool = threading.Event()

    @contextmanager
    def observe(self):
        # Patch only in the disposable process, after setup and migration.
        submit = self.owner.executor.submit
        capture = source.capture
        connect = psycopg.AsyncConnection.connect
        execute = psycopg.AsyncConnection.execute
        close = psycopg.AsyncConnection.close
        exit_tx = AsyncTransaction.__aexit__

        def hold(peer, value):
            captured = capture(peer, value)
            # The real S01 read and lock finalizers have finished. Keep the
            # source Future itself executing until this particular release.
            key = value["request_id"]
            self.started[key] = threading.get_ident()
            assert self.gates[key].wait(12)
            return captured

        def submitted(fn, peer, value):
            future = submit(fn, peer, value)
            self.submissions.append((value["request_id"], future))
            return future

        async def open_db(*args, **kwargs):
            db = await connect(*args, **kwargs)
            self.connected.append(db)
            return db

        async def sql(*args, **kwargs):
            self.statements += 1
            return await execute(*args, **kwargs)

        async def rollback(tx, typ, exc, tb):
            result = await exit_tx(tx, typ, exc, tb)
            if typ is not None:
                self.rollbacks.append(tx.connection)
                # Hold completion after native rollback to avoid an unrelated
                # idle transaction timeout while observing the cleanup grace.
                await self.pause(tx.connection)
            return result

        async def close_db(db):
            self.closes.append(db)
            replacement = len(self.connected) == 5 and db is self.connected[-1]
            if (self.mode == "driver" and db not in self.rollbacks) or replacement:
                await self.pause(db)
            await close(db)

        with (
            patch.object(self.owner.executor, "submit", submitted),
            patch.object(source, "capture", capture if self.mode == "driver" else hold),
            patch.object(psycopg.AsyncConnection, "connect", open_db),
            patch.object(psycopg.AsyncConnection, "execute", sql),
            patch.object(psycopg.AsyncConnection, "close", close_db),
            patch.object(AsyncTransaction, "__aexit__", rollback),
        ):
            yield

    async def pause(self, db):
        if self.finishing:
            return
        assert db not in self.releases
        self.releases[db] = asyncio.Event()
        await asyncio.wait_for(self.releases[db].wait(), 12)

    async def busy(self, client, value):
        charged = self.owner.operations.copy()
        assert len(charged) == 4 and manager() is self.owner
        before = self.counts()
        loop = asyncio.get_running_loop()
        existing = asyncio.all_tasks(loop)
        start = time.monotonic()
        reply = await client.post(RUNS, json={**value, "request_id": str(uuid4())})
        elapsed = time.monotonic() - start
        assert reply.status_code == 429 and reply.json()["code"] == "RUN_BUSY"
        assert elapsed < 1 and self.owner.operations == charged and self.counts() == before
        assert not asyncio.all_tasks(loop).difference(existing)
        return reply.status_code, round(elapsed * 1000, 3)

    def counts(self):
        return (
            len(self.connected),
            len(self.submissions),
            len(self.started),
            self.statements,
            len(self.closes),
            len(self.rollbacks),
            len(self.releases),
        )

    async def release_all(self):
        self.finishing = True
        self.release_pool.set()
        for event in self.gates.values():
            event.set()
        for event in self.releases.values():
            event.set()
        for request in self.requests:
            if not request.done():
                request.cancel()
        await asyncio.gather(*self.requests, return_exceptions=True)


async def observe_cleanup(client, db, value, first):
    """D7: witness real entry and retirement separately from the product timer."""
    assert first in {"close", "rollback"}
    trace = Holds("driver", [])
    owner = trace.owner
    assert not owner.operations and not owner.closed and owner.drain_result is None
    retire = Operation.retire
    started = {}
    origin = time.monotonic_ns()

    def now():
        return time.monotonic_ns() - origin

    async def mark_entry(op):
        assert op not in started and op.response.done() and op in owner.operations
        started[op] = now()
        await retire(op)

    async def hold(phase):
        before = owner.operations.copy()
        if phase == "close":
            reply = await client.post(RUNS, json=value)
        else:
            reply = await client.get(RUNS + "/" + str(uuid4()))
        received = now()
        (op,) = owner.operations - before
        await _until(lambda: op.connection in trace.releases)
        assert op.connection is trace.connected[-1] and op.cleanup_pending
        if phase == "close":
            assert op.commit_issued and reply.status_code == 202
            assert op.response.result() == ((202, reply.content), None)
            assert op.connection in trace.closes
        else:
            assert reply.status_code == 404 and reply.json()["code"] == "RUN_NOT_FOUND"
            assert op.primary.code == "RUN_NOT_FOUND" and op.connection in trace.rollbacks
        return op, {
            "phase": phase,
            "status": reply.status_code,
            "start_ns": started[op],
            "response_ns": received,
            "deadline_ns": started[op] + 1_000_000_000,
        }

    async def observe(op, row):
        # Anchor to retire() entry, not the response, the last request or shutdown.
        remaining = row["deadline_ns"] - now()
        assert remaining > 0
        done, _ = await asyncio.wait({op.coordinator}, timeout=remaining / 1_000_000_000)
        row["observed_ns"] = now()
        assert not op.coordinator.cancelling() and not op.disposal
        if done:
            op.coordinator.result()
            assert op.settled() and op.connection.closed and op not in owner.operations
            row["outcome"] = "RETIRED"
        else:
            assert op in owner.operations and not op.coordinator.done()
            assert op.cleanup_pending and not op.connection.closed
            row["outcome"] = "STILL_HELD"
        # The independent cutoff can precede dispatch of the product timer.
        await _until(lambda: op.cleanup_observation is not None)
        record = op.cleanup_observation
        assert record.outcome == row["outcome"]
        row["product"] = {
            "start_ns": record.start_ns - origin,
            "deadline_ns": record.deadline_ns - origin,
            "observed_ns": record.observed_ns - origin,
            "outcome": record.outcome,
        }
        return record

    def release(op, row):
        row["release_ns"] = now()
        trace.releases[op.connection].set()

    with trace.observe(), patch.object(Operation, "retire", mark_entry):
        try:
            early, a = await hold(first)
            await asyncio.sleep(0.5)
            late, b = await hold("rollback" if first == "close" else "close")
            assert len(started) == 2 and early.connection is not late.connection
            assert owner.operations == {early, late}
            stored = snapshot(db)
            assert list(map(len, stored)) == [1, 1, 1, 0, 1]
            assert str(stored[0][0][1]) == value["request_id"]
            assert stored[0][0][0] == stored[1][0][0] == stored[2][0][0]
            assert stored[1][0][1] == "QUEUED"
            statements = trace.statements
            sizes = [len(owner.operations)]
            first_record = await observe(early, a)
            assert owner.operations == {early, late} and not owner.closed
            assert late.cleanup_observation is None
            sizes.append(len(owner.operations))
            release(late, b)
            second_record = await observe(late, b)
            assert owner.operations == {early} and not early.coordinator.done()
            sizes.append(len(owner.operations))
            release(early, a)
            done, _ = await asyncio.wait({early.coordinator}, timeout=2)
            assert done and not early.coordinator.cancelling() and not early.disposal
            early.coordinator.result()
            assert early.settled() and early.connection.closed and not owner.operations
            drained = now()
            sizes.append(len(owner.operations))
        finally:
            await trace.release_all()
            await _until(lambda: not owner.operations)
    assert owner.drain_result is None and snapshot(db) == stored
    assert trace.statements == statements and len(trace.connected) == 2
    assert Counter(trace.closes) == Counter(trace.connected)
    assert early.cleanup_observation is first_record
    assert late.cleanup_observation is second_record
    assert list(owner.cleanup_observations) == [first_record, second_record]
    return {
        "observer": "OPERATION",
        "requests": [a, b],
        "occupancy": sizes,
        "closes": len(trace.closes),
        "rollbacks": len(trace.rollbacks),
        "quota": stored[4][0][1:],
        "drained_ns": drained,
    }


async def saturate(client, db, value, mode):
    assert mode in {"source", "queued", "driver"}
    keys = [str(uuid4()) for _ in range(4)]
    trace = Holds(mode, keys)
    owner = trace.owner
    assert not owner.operations and owner.executor._max_workers == 4
    # Queue two real submissions deterministically without changing the manager
    # or its limit. These two test-only thread gates are not API operations.
    blockers = []
    if mode == "queued":
        blockers = [owner.executor.submit(trace.release_pool.wait, 15) for _ in range(2)]
    timings = []
    sizes = []
    with trace.observe():
        try:
            for i, key in enumerate(keys):
                if mode == "driver" and i >= 2:
                    task = client.get(RUNS + "/" + key)
                else:
                    task = client.post(RUNS, json={**value, "request_id": key})
                trace.requests.append(asyncio.create_task(task))
            queued = 2 if mode == "queued" else 0
            if mode == "driver":
                await _until(lambda: len(trace.releases) == 4)
                replies = await asyncio.gather(*trace.requests)
                assert [r.status_code for r in replies] == [202, 202, 404, 404]
                assert all(r.json()["code"] == "RUN_NOT_FOUND" for r in replies[2:])
                assert len(trace.rollbacks) == len(trace.closes) == 2
                assert all(op.cleanup_pending for op in owner.operations)
            else:
                await _until(
                    lambda: len(trace.submissions) == 4 and len(trace.started) == 4 - queued
                )
                assert len(set(trace.started.values())) == 4 - queued
                assert sum(not f.running() and not f.done() for _, f in trace.submissions) == queued
                assert {op.source_future for op in owner.operations} == {
                    f for _, f in trace.submissions
                }
                assert all(not f.done() for _, f in trace.submissions)
            held = owner.operations.copy()
            assert len(held) == 4 and all(isinstance(op, Operation) for op in held)
            assert {op.connection for op in held} == set(trace.connected)
            assert len({db.info.backend_pid for db in trace.connected}) == 4
            sizes.append(len(held))
            timings.append(await trace.busy(client, value))
            if mode != "driver":
                for task in trace.requests:
                    task.cancel()
                await asyncio.gather(*trace.requests, return_exceptions=True)
                assert all(task.cancelled() for task in trace.requests)
                assert all(op.revoked and not op.commit_issued for op in held)
            counts = trace.counts()
            sizes.append(len(owner.operations))
            timings.append(await trace.busy(client, value))
            # Elapsed grace must not be confused with resource retirement.
            start = time.monotonic()
            await asyncio.sleep(1.1)
            grace_ms = (time.monotonic() - start) * 1000
            assert grace_ms > 1000
            assert trace.counts() == counts and owner.operations == held
            assert all(not op.coordinator.done() and not op.connection.closed for op in held)
            sizes.append(len(owner.operations))
            timings.append(await trace.busy(client, value))
            if mode == "driver":
                selected = next(op for op in held if op.connection in trace.closes)
                trace.releases[selected.connection].set()
            else:
                key = next(iter(trace.started))
                future = dict(trace.submissions)[key]
                selected = next(op for op in held if op.source_future is future)
                trace.gates[key].set()
            await asyncio.wait_for(asyncio.shield(selected.coordinator), 2)
            if queued:
                await _until(lambda: len(trace.started) == 3)
            assert selected.settled() and selected.connection.closed
            assert owner.operations == held - {selected}
            sizes.append(len(owner.operations))
            # Hold the sole replacement's close. A second admission must fail.
            assert trace.statements == counts[3]
            replacement = await client.get(RUNS)
            assert replacement.status_code == 200 and len(trace.connected) == 5
            await _until(lambda: trace.connected[-1] in trace.releases)
            assert len(owner.operations) == 4 and selected not in owner.operations
            assert owner.operations.issuperset(held - {selected})
            after_replacement = trace.statements
            sizes.append(len(owner.operations))
            timings.append(await trace.busy(client, value))
            assert (await client.get("/api/v1/health")).status_code == 200
        finally:
            await trace.release_all()
            await _until(lambda: not owner.operations)
    assert all(blocker.result(timeout=1) for blocker in blockers)
    sizes.append(len(owner.operations))
    assert trace.statements == after_replacement
    assert len(trace.connected) == len(set(trace.connected)) == 5
    assert Counter(trace.closes) == Counter(trace.connected)
    assert all(conn.closed for conn in trace.connected)
    assert all(op.coordinator.done() and op.settled() for op in held)
    assert all(
        f.done() and not f.cancelled() and f.exception() is None for _, f in trace.submissions
    )
    if mode != "driver":
        assert len(trace.started) == 4 and all(not op.commit_issued for op in held)
    rows = snapshot(db)
    expected = set(keys[:2]) if mode == "driver" else set()
    assert {str(row[1]) for row in rows[0]} == expected
    assert list(map(len, rows)) == [len(expected)] * 3 + [0, 1]
    return {
        "occupancy": sizes,
        "busy": [status for status, _ in timings],
        "busy_ms": [elapsed for _, elapsed in timings],
        "grace_ms": round(grace_ms, 3),
        "submissions": len(trace.submissions),
        "connections": len(trace.connected),
        "closes": len(trace.closes),
        "cancelled": sum(task.cancelled() for task in trace.requests),
        "queued": queued,
        "rollbacks": len(trace.rollbacks),
        "quota": rows[4][0][1:],
    }
