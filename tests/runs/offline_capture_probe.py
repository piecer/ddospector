"""A03: revoke a real ASGI admission while its S01 file is still being read."""

import asyncio
import errno
import json
import os
import threading
import time
from contextlib import contextmanager
from unittest.mock import patch
from uuid import uuid4

import psycopg
from lease_recovery_probe import snapshot

from aiddos.api import scenario_persistence as persistence
from aiddos.runs.lifetime import manager

ROUTE = "/api/v1/offline-runs"


class RegistryRead:
    """Hold only the matched registry read. Keep the actual lock and both finalizers."""

    def __init__(self, peer):
        self.peer = peer
        self.loop = asyncio.get_running_loop()
        self.entered = asyncio.Event()
        self.release = threading.Event()
        self.threads = {}
        self.history = peer.history
        self.descriptor = persistence.descriptor
        self.stream = persistence.stream_for

    def observe(self, phase):
        # Check the real RLock from its owner, not just the state of a future.
        assert self.peer.lock._is_owned() and phase not in self.threads
        self.threads[phase] = threading.get_ident()

    def observe_history(self, scenario_id):
        self.observe("history")
        history = self.history(scenario_id)
        self.observe("history_returned")
        return history

    def lock_available(self):
        # Called from the ASGI thread, which must never release the source's lock.
        if not self.peer.lock.acquire(blocking=False):
            return False
        self.peer.lock.release()
        return True

    @contextmanager
    def observe_descriptor(self, path, *args, **kwargs):
        with self.descriptor(path, *args, **kwargs) as fd:
            yield fd
        if path == self.peer.path:
            assert fd == self.fd
            try:
                os.fstat(fd)
            except OSError as error:
                assert error.errno == errno.EBADF
            else:
                raise AssertionError("registry descriptor still open")
            self.observe("descriptor_closed")

    @contextmanager
    def hold_stream(self, fd, mode):
        with self.stream(fd, mode) as stream:
            if mode != "rb" or not os.path.samestat(os.fstat(fd), self.peer.path.stat()):
                yield stream
                return
            self.fd = fd
            self.reader = stream
            yield self
        assert stream.closed
        self.observe("stream_closed")

    def read(self, size):
        self.observe("read")
        first = self.reader.read(1)
        assert first and size > 1
        self.loop.call_soon_threadsafe(self.entered.set)
        if not self.release.wait(10):
            raise TimeoutError("source barrier was not released")
        return first + self.reader.read(size - 1)


async def _interrupt(app, value, trigger, barrier, statements):
    # A cancelled ASGI callable, a disconnect message and a live timeout are distinct.
    disconnect = asyncio.Event()
    messages = []
    body = json.dumps(value).encode()
    disconnected = False

    async def receive():
        nonlocal body, disconnected
        if body is not None:
            raw, body = body, None
            return {"type": "http.request", "body": raw, "more_body": False}
        await disconnect.wait()
        disconnected = True
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": ROUTE,
        "raw_path": ROUTE.encode(),
        "query_string": b"",
        "headers": [(b"host", b"localhost"), (b"content-type", b"application/json")],
    }
    start = time.monotonic()
    request = asyncio.create_task(app(scope, receive, send))
    try:
        await asyncio.wait_for(barrier.entered.wait(), 3)
        (op,) = manager().operations
        assert start + 5 <= op.deadline <= time.monotonic() + 5
        assert statements and op.source_future.running() and not request.done()
        at_read = len(statements)
        if trigger == "shutdown":
            # Revoke with the actual read still in flight. Cancellation of the
            # waiting ASGI task comes only after observing the failed drain.
            try:
                await manager().shutdown()
            except RuntimeError as exc:
                assert str(exc) == "S02_DRAIN_INCOMPLETE"
            else:
                raise AssertionError("a live reader was reported drained")
            drain = manager().drain_result.copy()
            assert drain["outcome"] == "INCOMPLETE" and drain["source_pending"] == 1
            assert drain["db_pending"] == drain["disposal_unconfirmed"] == 0
            assert drain["retained_operations"] == 1 and op.revoked and not request.done()
            request.cancel()
        elif trigger == "cancel":
            request.cancel()
        elif trigger == "disconnect":
            disconnect.set()
        else:
            assert trigger == "expiry"
        # Non-cancelling wait: a harness timeout must not create the event under test.
        done, _ = await asyncio.wait({request}, timeout=6 if trigger == "expiry" else 1)
        assert done
        finished = time.monotonic()
        assert disconnected == (trigger == "disconnect")
        if trigger == "expiry":
            assert op.deadline <= finished < op.deadline + 1
        else:
            assert finished < op.deadline
        if trigger in {"cancel", "shutdown"}:
            assert request.cancelled() and not messages
            status = None
        else:
            request.result()
            headers, payload = messages
            assert headers["type"] == "http.response.start" and headers["status"] == 503
            assert payload["type"] == "http.response.body" and not payload.get("more_body")
            assert json.loads(payload["body"])["code"] == "RUN_DB_UNAVAILABLE"
            status = headers["status"]
        retained = manager().operations == {op} and op.source_future.running()
        assert retained and not op.coordinator.done() and not op.commit_issued
        assert not barrier.reader.closed and not barrier.lock_available()
        assert os.path.samestat(os.fstat(barrier.fd), barrier.peer.path.stat())
        revoked = op.revoked
        # Observation grace is not permission to recycle a still-running slot.
        done, _ = await asyncio.wait({op.coordinator}, timeout=1.1)
        held = time.monotonic() - finished
        assert not done and held > 1
        assert manager().operations == {op} and op.source_future.running()
        assert not barrier.reader.closed and not barrier.lock_available()
        assert os.path.samestat(os.fstat(barrier.fd), barrier.peer.path.stat())
        if trigger == "expiry":
            # A real response deadline enters retire() even while the source thread is held.
            record = op.cleanup_observation
            assert record.outcome == "STILL_HELD" and record.observed_ns >= record.deadline_ns
            assert not op.coordinator.cancelling()
    finally:
        barrier.release.set()
        if not request.done():
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)

    await asyncio.wait_for(asyncio.shield(op.coordinator), 2)
    assert not manager().operations and op.connection.closed and op.settled()
    if trigger == "expiry":
        assert op.cleanup_observation is record
    if trigger == "shutdown":
        assert manager().drain_result == drain
    assert barrier.lock_available()
    assert list(barrier.threads) == [
        "history",
        "read",
        "stream_closed",
        "descriptor_closed",
        "history_returned",
    ]
    assert len(set(barrier.threads.values())) == 1
    assert barrier.threads["read"] != threading.get_ident()
    return {
        "trigger": trigger,
        **({"drain": drain} if trigger == "shutdown" else {}),
        "status": status,
        "elapsed": finished - start,
        "held_after_response": held,
        "revoked_before_release": revoked,
        "retained_while_reading": retained,
        "retired_after_release": op.settled(),
        "source_threads": barrier.threads,
        "commit_issued": op.commit_issued,
        "late_statements": len(statements) - at_read,
    }, op.source_future.result()


async def interrupt_capture(app, value, trigger):
    # Let the successful seed finish retiring before identifying the held owner.
    for op in manager().operations.copy():
        await asyncio.wait_for(asyncio.shield(op.coordinator), 2)
    assert not manager().operations
    barrier = RegistryRead(app.state.chat.scenarios)
    statements = []
    native = psycopg.AsyncConnection.execute

    async def observe(connection, query, *args, **kwargs):
        statements.append(query)
        return await native(connection, query, *args, **kwargs)

    with (
        patch.object(barrier.peer, "history", barrier.observe_history),
        patch.object(persistence, "descriptor", barrier.observe_descriptor),
        patch.object(persistence, "stream_for", barrier.hold_stream),
        patch.object(psycopg.AsyncConnection, "execute", observe),
    ):
        return await _interrupt(app, value, trigger, barrier, statements)


def revoked_capture(client, db, value, detail, trigger):
    peer = client.app.state.chat.scenarios
    original = peer.path.read_bytes()
    request = {**value, "request_id": str(uuid4())}
    # Compare every row including bytea, without copying request data into diagnostics.
    before = snapshot(db)
    assert list(map(len, before)) == [1, 1, 1, 0, 1]
    proof, late = client.portal.call(interrupt_capture, client.app, request, trigger)
    # A successful late capture must be discarded, not mistaken for a read error.
    assert late == detail["snapshot"] and peer.path.read_bytes() == original
    after = snapshot(db)
    lookup = client.get(f"{ROUTE}/by-request/{request['request_id']}")
    proof.update(
        unchanged=before == after,
        jobs_before=len(before[1]),
        jobs_after=len(after[1]),
        by_request=lookup.status_code,
        lookup_code=lookup.json().get("code"),
    )
    return proof
