"""A20: drive the real ASGI lifespan in a disposable guarded API process."""

import asyncio
import os
import time
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import httpx2
import psycopg
from fastapi.testclient import TestClient
from lease_recovery_probe import h, snapshot
from offline_capture_probe import RegistryRead

from aiddos.api import scenario_persistence as persistence
from aiddos.api.app import create_app
from aiddos.runs.lifetime import manager
from aiddos.runs.migrate import migrate
from tests.api.scenario_producer import canonical, definition, register_targets

RUNS = "/api/v1/offline-runs"
UNAVAILABLE = {"code": "RUN_DB_UNAVAILABLE", "message": "Offline run storage is unavailable."}


async def _admission(client, value):
    statuses = []
    for response in (await client.get(RUNS), await client.post(RUNS, json=value)):
        assert response.status_code == 503 and response.content == canonical(UNAVAILABLE)
        assert response.headers["cache-control"] == "no-store"
        statuses.append(response.status_code)
    return statuses


class Holds:
    """Control only the matched read, driver return and two local close outcomes."""

    def __init__(self, app):
        self.registry = RegistryRead(app.state.chat.scenarios)
        self.handles = {}
        self.backends = []
        self.attempts = []
        self.cancelled = 0
        self.cancel_requests = 0
        self.revoked = asyncio.Event()
        self.closing = asyncio.Event()
        self.returning = asyncio.Event()
        self.release = asyncio.Event()
        self.phase = "clean"

    @contextmanager
    def installed(self):
        driver = psycopg.AsyncConnection
        connect, execute, close = driver.connect, driver.execute, driver.close
        barrier = self.registry

        async def acquire(*args, **kwargs):
            name = self.phase
            assert name not in self.handles
            handle = await connect(*args, **kwargs)
            self.handles[name] = handle
            self.backends.append(handle.info.backend_pid)
            return handle

        async def query(handle, *args, **kwargs):
            cursor = await execute(handle, *args, **kwargs)
            if handle is self.handles.get("driver"):
                # Real SQL has returned. Hold its driver wrapper across cancellation.
                assert not self.returning.is_set()
                self.returning.set()
                try:
                    await asyncio.wait_for(self.release.wait(), 5)
                except asyncio.CancelledError:
                    self.cancelled += 1
                    self.revoked.set()
                    await asyncio.wait_for(self.release.wait(), 5)
            return cursor

        async def dispose(handle):
            self.attempts.append(handle)
            if handle is self.handles.get("ambiguous"):
                raise OSError("injected unconfirmed close")
            if handle is self.handles.get("closing"):
                self.closing.set()
                await asyncio.wait_for(self.release.wait(), 12)
            await close(handle)

        with (
            patch.object(driver, "connect", acquire),
            patch.object(driver, "execute", query),
            patch.object(driver, "close", dispose),
            patch.object(barrier.peer, "history", barrier.observe_history),
            patch.object(persistence, "descriptor", barrier.observe_descriptor),
            patch.object(persistence, "stream_for", barrier.hold_stream),
        ):
            try:
                yield
            finally:
                self.registry.release.set()
                self.release.set()

    async def occupy(self, client, value):
        for self.phase in ("ambiguous", "closing"):
            response = await client.get(RUNS)
            assert response.status_code == 200 and response.json()["total"] == 0
        await asyncio.wait_for(self.closing.wait(), 2)
        self.phase = "source"
        start = time.monotonic_ns()
        response = await client.post(RUNS, json=value)
        elapsed = (time.monotonic_ns() - start) // 1_000_000
        assert response.status_code == 503 and response.content == canonical(UNAVAILABLE)
        assert self.registry.entered.is_set() and not self.registry.reader.closed
        assert not self.registry.lock_available()
        assert 5000 <= elapsed < 6000
        # Request expiry is not API termination. A fourth real read still enters.
        self.phase = "driver"
        task = asyncio.create_task(client.get(RUNS))
        await asyncio.wait_for(self.returning.wait(), 2)
        self.phase = "closed"
        assert len(manager().operations) == len(self.handles) == 4
        busy = await client.get(RUNS)
        assert busy.status_code == 429 and busy.json()["code"] == "RUN_BUSY"
        return elapsed, task

    def retained(self, owner):
        assert len(owner.operations) == 4 and self.cancelled == 1
        assert all(op.revoked and not op.commit_issued for op in owner.operations)
        named = {op.connection: op for op in owner.operations}
        assert set(named) == set(self.handles.values())
        source = named[self.handles["source"]]
        assert source.source_future.running() and not self.registry.lock_available()
        assert not self.registry.reader.closed
        assert os.path.samestat(os.fstat(self.registry.fd), self.registry.peer.path.stat())
        driver = named[self.handles["driver"]]
        assert driver.cancel_sent and not driver.driver_task.done()
        # Several cancel() calls can coalesce into one delivered CancelledError.
        self.cancel_requests = driver.driver_task.cancelling()
        assert self.cancel_requests == 1
        assert named[self.handles["closing"]].cleanup_pending
        ambiguous = named[self.handles["ambiguous"]]
        assert ambiguous.coordinator.done() and not ambiguous.settled()
        assert ambiguous.disposal == ["CLOSE_ERROR"]
        assert ambiguous.cleanup_observation.outcome == "UNCONFIRMED"
        assert named[self.handles["closing"]].cleanup_observation.outcome == "STILL_HELD"
        assert self.attempts == [self.handles["ambiguous"], self.handles["closing"]]
        return source, ambiguous

    async def retire(self, owner, request, value):
        source, ambiguous = self.retained(owner)
        handles = self.handles
        tasks = [op.coordinator for op in owner.operations]
        self.registry.release.set()
        self.release.set()
        await asyncio.wait_for(asyncio.gather(*tasks), 3)
        response = await request
        assert response.status_code == 503 and response.content == canonical(UNAVAILABLE)
        assert owner.operations == {ambiguous} and not ambiguous.connection.closed
        assert all(handle.closed for key, handle in handles.items() if key != "ambiguous")
        assert source.settled()
        assert source.source_future.result()["scenario"]["digest"] == value["scenario_digest"]
        assert self.registry.reader.closed and self.registry.lock_available()
        assert list(self.registry.threads) == [
            "history", "read", "stream_closed", "descriptor_closed", "history_returned",
        ]
        assert len(set(self.registry.threads.values())) == 1


async def _exercise(app, db, value, output, mixed):
    owner = manager()
    assert not owner.operations and owner.drain_result is None and not owner.closed
    before = snapshot(db)
    assert list(map(len, before)) == [0, 0, 0, 0, 1]
    holds = Holds(app)
    registry = holds.registry.peer.path.read_bytes()
    messages, start, stop = [], asyncio.Event(), asyncio.Event()

    async def receive():
        if not start.is_set():
            return {"type": "lifespan.startup"}
        await stop.wait()
        return {"type": "lifespan.shutdown"}

    async def send(message):
        messages.append(message["type"])
        start.set()

    # Exercise the application's combined lifespan, not a call to shutdown in its place.
    scope = {"type": "lifespan", "asgi": {"version": "3.0"}, "state": {}}
    async with httpx2.AsyncClient(
        transport=httpx2.ASGITransport(app=app), base_url="http://localhost", trust_env=False
    ) as client, asyncio.timeout(20):
        lifespan = asyncio.create_task(app(scope, receive, send))
        await asyncio.wait_for(start.wait(), 2)
        assert messages == ["lifespan.startup.complete"]
        with holds.installed():
            timeout_ms = None
            if mixed:
                timeout_ms, request = await holds.occupy(client, value)
            else:
                observed = await client.get(RUNS)
                assert observed.status_code == 200 and observed.json()["total"] == 0
                await asyncio.gather(*(op.coordinator for op in owner.operations.copy()))
                assert not owner.operations and holds.handles["clean"].closed
            started = time.monotonic_ns()
            stop.set()
            admitted = []
            if mixed:
                # During grace, closed admission takes precedence over RUN_BUSY.
                await asyncio.wait_for(holds.revoked.wait(), 1)
                assert owner.closed and not lifespan.done() and owner.drain_result is None
                admitted = await _admission(client, value)
                assert not lifespan.done() and owner.drain_result is None
                holds.retained(owner)
            failure = None
            try:
                await lifespan
            except RuntimeError as exc:
                assert mixed and str(exc) == "S02_DRAIN_INCOMPLETE"
                failure = str(exc)
            grace = (time.monotonic_ns() - started) // 1_000_000
            result = "shutdown.failed" if mixed else "shutdown.complete"
            assert messages == ["lifespan.startup.complete", "lifespan." + result]
            assert owner.closed and manager() is owner
            drain = owner.drain_result
            raw = canonical(drain)
            assert len(raw) + 1 <= 512
            if mixed:
                assert failure and 900 <= grace < 1900
                holds.retained(owner)
            # Save what the lifespan reported before releasing even one fixture barrier.
            (output / "shutdown.json").write_bytes(raw)
            admitted += await _admission(client, value)
            if mixed:
                await holds.retire(owner, request, value)
            try:
                await owner.shutdown()
            except RuntimeError as exc:
                assert mixed and str(exc) == failure
            else:
                assert not mixed
            admitted += await _admission(client, value)
            assert manager() is owner and owner.closed and owner.drain_result is drain
            assert canonical(drain) == raw and holds.registry.peer.path.read_bytes() == registry
            assert snapshot(db) == before
            assert len(holds.handles) == (4 if mixed else 1)
            assert len(set(holds.backends)) == len(holds.handles)
            assert db.info.backend_pid not in holds.backends
            return {
                "lifespan": result, "exception": failure, "admission": admitted,
                "drain": drain, "grace_ms": grace, "source_timeout_ms": timeout_ms,
                "after_release": len(owner.operations), "driver_cancellations": holds.cancelled,
                "driver_cancel_requests": holds.cancel_requests,
                "close_attempts": [holds.attempts.count(h) for h in holds.handles.values()],
                "backend_pids": holds.backends,
                "source_finalizers": list(holds.registry.threads), "unchanged": True,
            }


def exercise(data, result):
    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    output = Path(data["output"])
    app = create_app(state_path=output / "draft.json")
    # Use the existing real S01 endpoints to seed a definition, without opening
    # a second lifespan. The test client does not submit any Runs.
    client = TestClient(app, base_url="http://localhost", follow_redirects=False)
    try:
        created = client.post(
            "/api/v1/scenarios",
            json={"revision": 0, "definition": definition(register_targets(client))},
        )
        assert created.status_code == 201
        version = created.json()["scenario"]
    finally:
        client.close()
    value = {
        "mode": "OFFLINE", "request_id": str(uuid4()), "scenario_id": version["id"],
        "scenario_version": version["version"], "scenario_digest": version["digest"],
    }
    with psycopg.connect(**h.connection_parameters(Path(data["socket"])), autocommit=True) as db:
        mixed = data["case"] == "release-mixed"
        result["release"] = asyncio.run(_exercise(app, db, value, output, mixed))
