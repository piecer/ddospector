"""A01: exercise the closed application against a private two-version S01 history."""

import asyncio
import gc
import hashlib
import os
import socket
import stat
import threading
import weakref
from contextlib import ExitStack, contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import psycopg
from fastapi.testclient import TestClient
from lease_recovery_probe import ROOT, h, snapshot, supervised_child
from offline_capture_probe import interrupt_capture
from s01_legacy import CLOSED_RESPONSES, DENIALS, INHERITED

from aiddos.api import scenario_persistence as io
from aiddos.api import scenario_recovery as recovery
from aiddos.api.app import create_app
from aiddos.api.encoding import strict_json
from aiddos.api.errors import DraftError
from aiddos.api.models import TargetInput
from aiddos.api.scenario_store import ScenarioStore
from aiddos.api.scenarios import ScenarioInput
from aiddos.api.store import DraftStore
from aiddos.runs import repository
from aiddos.runs.lifetime import manager
from aiddos.runs.migrate import migrate
from tests.api.scenario_producer import canonical, definition

RUNS = "/api/v1/offline-runs"
SCENARIOS = "/api/v1/scenarios"


def _seed(path, state):
    drafts = DraftStore(path)
    store = ScenarioStore(drafts)
    targets = [
        drafts.create_target(
            TargetInput(name=kind, kind=kind, address="never-resolve.invalid")
        ).model_dump()
        for kind in ("DUT", "SINK")
    ]
    value = definition(targets)
    initial = ScenarioInput.model_validate({"revision": 0, "definition": value})
    first = store.save(initial)["scenario"]
    update = {"revision": 1, "definition": {**value, "name": "second"}}
    second = store.save(ScenarioInput.model_validate(update), first["id"])["scenario"]
    if state != "clean":
        # Stop a real S01 save at replacement, retaining both pending names.
        with patch.object(os, "replace", side_effect=OSError("publication fault")) as fault:
            try:
                candidate = ScenarioInput.model_validate({"revision": 2, "definition": value})
                store.save(candidate, first["id"])
            except DraftError as exc:
                assert exc.code == "SCENARIO_STATE_UNAVAILABLE"
            else:
                raise AssertionError("publication unexpectedly succeeded")
            fault.assert_called_once_with(store.pending_path / "publish", store.path)
        assert store.coordinator.blocked
        assert (store.pending_path / "publish").samefile(store.pending_path / "candidate")
    return store, [first, second]


def _prepare(root, state):
    root.mkdir(mode=0o700)
    (root / "caller").write_bytes(b"not a scenario or a cleanup target")
    path = root / "draft.json"
    predecessor, versions = _seed(path, state)
    if state != "ready":
        return predecessor, versions, None
    # Retire the writer before explicit recovery. Never serialize the one-use ticket.
    old = weakref.ref(predecessor.coordinator)
    del predecessor
    gc.collect()
    assert old() is None
    seen, raw, _ = recovery.inspect_storage(path)
    assert seen["phase"] == "PREPARED" and set(seen["entries"]) == {"publish", "candidate"}
    archive = root / "archive"
    ready = recovery.recover(path, seen["review"], archive)
    assert ready["status"] == "READY" and ready["action"] == "RECONCILE"
    assert (archive / "receipt.bin").read_bytes() == raw
    assert io.pending_entries(archive / "pending") == seen["entries"]
    return None, versions, ready["ticket"]


def _image(root):
    # No symlink traversal. Include inode, link count, metadata and actual bytes,
    # so replacing an entry with identical content is not an invisible cleanup.
    image = {}
    for path in [root, *sorted(root.rglob("*"))]:
        info = path.lstat()
        assert stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)
        image[str(path.relative_to(root))] = (
            info.st_dev,
            info.st_ino,
            info.st_nlink,
            info.st_mode,
            info.st_ctime_ns,
            info.st_mtime_ns,
            path.read_bytes() if stat.S_ISREG(info.st_mode) else None,
        )
    return image


def _routes(app):
    # Included routers are lazy on the locked FastAPI version. Use effective
    # contexts, not just top-level routes or the cached OpenAPI document.
    routes = []
    for route in app.routes:
        items = (
            route.effective_route_contexts()
            if hasattr(route, "effective_route_contexts")
            else [route]
        )
        for item in items:
            routes.extend((method, item.path) for method in item.methods)
    assert len(routes) == len(set(routes))
    assert {(m, p) for m, p in routes if p.startswith(RUNS)} == {
        ("POST", RUNS),
        ("GET", RUNS),
        ("GET", RUNS + "/by-request/{request_id}"),
        ("GET", RUNS + "/{run_id}"),
        ("GET", RUNS + "/{run_id}/events"),
        ("POST", RUNS + "/{run_id}/cancel"),
    }
    # Keep later, unrelated capabilities out of the historical coverage check.
    assert set(INHERITED) <= set(routes), sorted(set(INHERITED) - set(routes))
    return sorted(routes)


def _legacy(client, versions):
    # The default authorities are closed in the harness child. No network or
    # storage lookup may be needed to decide a legacy denial.
    denials = []
    with (
        patch.object(DraftStore, "_read", side_effect=AssertionError) as draft,
        patch.object(ScenarioStore, "_read", side_effect=AssertionError) as source,
        patch.object(psycopg.AsyncConnection, "connect", side_effect=AssertionError) as db,
        patch.object(socket, "getaddrinfo", side_effect=AssertionError) as dns,
        patch.object(socket.socket, "connect", side_effect=AssertionError) as connect,
    ):
        for path, code in DENIALS.items():
            status, message = CLOSED_RESPONSES[code]
            for body in (b"", b"not-json", b"{}", b'{"mode":"LIVE"}'):
                reply = client.post(
                    path, content=body, headers={"content-type": "application/json"}
                )
                assert reply.status_code == status, path
                assert reply.headers.get("cache-control") == "no-store", path
                payload = strict_json(reply.content)
                assert payload == {"code": code, "message": message}, path
                denials.append([path, reply.status_code, payload])
        draft.assert_not_called()
        source.assert_not_called()
        db.assert_not_called()
        dns.assert_not_called()
        connect.assert_not_called()
    replies = [
        client.get(path)
        for path in (
            "/api/v1/health",
            "/api/v1/workspace",
            SCENARIOS,
            SCENARIOS + "/" + versions[0]["id"],
        )
    ]
    assert all(r.status_code == 200 and r.headers["cache-control"] == "no-store" for r in replies)
    health, workspace, page, history = (r.json() for r in replies)
    assert health == {"status": "ok", "version": "0.1.0-ui", "mode": "OFFLINE"}
    assert workspace["runs"] == [] and workspace["agent_profile"]["execution_enabled"] is False
    assert workspace["meta"]["live_enabled"] is False
    assert [r["action"] for r in workspace["audit"]] == ["target.created", "target.created"]
    assert page["execution_enabled"] is history["execution_enabled"] is False
    assert page["revision"] == history["revision"] == 2 and page["total"] == 1
    assert canonical(page["items"]) == canonical(versions[1:])
    assert canonical(history["versions"]) == canonical(versions)
    assert all(v["execution_enabled"] is False for v in versions)
    return {
        "denials": denials,
        "reads": [hashlib.sha256(r.content).hexdigest() for r in replies],
    }


class Guard:
    def __init__(self, client, versions, initial, ticket, state):
        self.client = client
        self.versions = versions
        self.peer = client.app.state.chat.scenarios
        self.owner = self.peer.coordinator
        self.lock = self.owner.lock
        self.ticket = ticket
        self.initial = initial
        self.routes = _routes(client.app)
        self.state = state
        self.checks = []
        self.source_access = []
        self.unchanged()
        self.baseline = _legacy(client, versions)
        self.check("initial")

    def unchanged(self):
        assert self.peer.coordinator is self.owner
        assert self.peer.lock is self.owner.lock is self.lock
        assert self.owner.blocked is (self.state == "quarantine")
        assert self.owner.known is (self.state != "ready")
        assert self.owner.ticket == self.ticket
        assert not self.lock._is_owned() and self.lock.acquire(blocking=False)
        self.lock.release()
        assert _image(self.peer.path.parent) == self.initial

    def check(self, name):
        self.unchanged()
        assert _routes(self.client.app) == self.routes
        assert _legacy(self.client, self.versions) == self.baseline
        self.unchanged()
        self.checks.append(name)

    @contextmanager
    def source_window(self, name):
        # Runs requests only: do not count the independent S01 readbacks in check().
        history = ScenarioStore.history
        descriptor = io.descriptor
        reads, opens, forbidden = [], [], []

        def violation(operation):
            # Retain the failure even if caught by the caller, never the arguments or ticket.
            forbidden.append(operation)
            raise AssertionError(f"unexpected S01 access: {operation}")

        def observe_history(store, scenario_id):
            if store is not self.peer or store.coordinator is not self.owner:
                violation("history owner")
            if store.lock is not self.lock or not self.lock._is_owned():
                violation("history lock")
            if scenario_id != self.versions[0]["id"]:
                violation("history identity")
            reads.append(threading.get_ident())
            return history(store, scenario_id)

        def observe_open(path, flags, *args, **kwargs):
            if path != self.peer.path or kwargs.get("dir_fd") is not None:
                violation("registry path")
            if flags != os.O_RDONLY or not self.lock._is_owned():
                violation("registry access")
            opens.append(threading.get_ident())
            return descriptor(path, flags, *args, **kwargs)

        def refuse(operation):
            def reject(*args, **kwargs):
                violation(operation)

            return reject

        # This child owns the app and all participating threads. Restore guards
        # before checking the original ticket and manual save eligibility.
        with ExitStack() as stack:
            ticket = property(
                refuse("ticket read"), refuse("ticket write"), refuse("ticket delete")
            )
            stack.enter_context(patch.object(type(self.owner), "ticket", ticket, create=True))
            writes = ("save", "save_receipt", "_write", "_write_locked")
            for target, operations in (
                (ScenarioStore, ("__init__", "_admission", *writes)),
                (DraftStore, ("_write",)),
                (io, ("write_frame", "write_candidate")),
            ):
                for operation in operations:
                    stack.enter_context(patch.object(target, operation, refuse(operation)))
            stack.enter_context(patch.object(ScenarioStore, "history", observe_history))
            stack.enter_context(patch.object(io, "descriptor", observe_open))
            yield
        assert not forbidden, (name, forbidden)
        assert reads == opens, name
        self.source_access.append([name, len(reads)])

    def call(self, name, method, path, status, body=None, *, code=None):
        with self.source_window(name):
            reply = self.client.request(method, path, json=body)
        assert reply.status_code == status, name
        assert reply.headers["cache-control"] == "no-store"
        if code is not None:
            assert reply.json()["code"] == code, name
        self.check(name)
        return reply.json()


def _exercise_routes(guard, data, db, value):
    call = guard.call
    call("malformed", "POST", RUNS, 422, {}, code="VALIDATION_ERROR")
    call("live", "POST", RUNS, 409, {**value, "mode": "LIVE"}, code="LIVE_NOT_AVAILABLE")
    missing = {**value, "scenario_version": 3}
    call("missing", "POST", RUNS, 404, missing, code="RUN_SOURCE_NOT_FOUND")
    wrong = {**value, "scenario_digest": "0" * 64}
    call("bad-digest", "POST", RUNS, 409, wrong, code="RUN_SOURCE_CONFLICT")
    queued = call("create", "POST", RUNS, 202, value)
    assert queued["snapshot"]["source_revision"] == 2
    assert canonical(queued["snapshot"]["scenario"]) == canonical(guard.versions[0])
    assert queued["run"]["state"] == "QUEUED"
    path = RUNS + "/" + queued["run"]["id"]
    assert call("list", "GET", RUNS, 200)["items"] == [queued["run"]]
    assert call("by-request", "GET", RUNS + "/by-request/" + value["request_id"], 200) == queued
    assert call("detail", "GET", path, 200) == queued
    assert call("events", "GET", path + "/events", 200)["total"] == 1
    assert call("replay", "POST", RUNS, 200, value) == queued
    call("conflict", "POST", RUNS, 409, missing, code="RUN_IDEMPOTENCY_CONFLICT")
    cancelled = call("cancel", "POST", path + "/cancel", 200, {})
    assert cancelled["run"]["state"] == "CANCELLED" and cancelled["run"]["event_count"] == 2
    assert call("cancel-again", "POST", path + "/cancel", 200, {}) == cancelled
    assert call("terminal-replay", "POST", RUNS, 200, value) == cancelled

    # Lose only the acknowledgement of a second, real PostgreSQL commit.
    native = repository.commit
    committed = []

    async def lost(op, *, mutation=False):
        await native(op, mutation=mutation)
        if mutation:
            committed.append(True)
            raise psycopg.OperationalError("controlled acknowledgement loss")

    extra = {**value, "request_id": str(uuid4())}
    with patch.object(repository, "commit", lost):
        call("uncertain", "POST", RUNS, 503, extra, code="RUN_COMMIT_UNCERTAIN")
    assert committed == [True]
    recovered = call("recover", "GET", RUNS + "/by-request/" + extra["request_id"], 200)
    assert recovered["run"]["request_id"] == extra["request_id"]
    assert recovered["run"]["state"] == "QUEUED" and recovered["snapshot"] == queued["snapshot"]
    assert call("explicit-retry", "POST", RUNS, 200, extra) == recovered
    run_id = recovered["run"]["id"]
    out = Path(data["output"])
    env = h.child_environment(out)
    env.update(
        DDOSPECTOR_RUN_DB_SOCKET=data["socket"],
        DDOSPECTOR_UI_STATE_PATH=str(guard.peer.drafts.path),
        PYTHONPATH=str(ROOT / "src"),
    )
    with supervised_child(
        out,
        "selected",
        [data["python"], "-m", "ddospector.runs.worker", "--run-id", run_id],
        env=env,
    ) as worker:
        assert worker.wait(timeout=12) == 0
    guard.check("worker")
    final = call("completed", "GET", RUNS + "/" + run_id, 200)
    assert final["run"]["state"] == "SUCCEEDED" and final["result"]["defense_verdict"] is None
    inputs, jobs, events, results, quota = snapshot(db)
    assert [row[3] for row in inputs] == [canonical(value), canonical(extra)]
    assert [row[5] for row in inputs] == [canonical(queued["snapshot"])] * 2
    states = {str(row[0]): row[1] for row in jobs}
    assert states == {queued["run"]["id"]: "CANCELLED", run_id: "SUCCEEDED"}
    assert len(results) == 1 and str(results[0][0]) == run_id
    assert len(events) == 2 + final["run"]["event_count"]
    return queued, [states[str(row[0])] for row in inputs], quota[0][1:]


def _close_error(guard, value):
    # Scope the close fault to the registry descriptor in scenario_persistence.
    # Never retry a numeric fd after the real close, even on an apparent I/O error.
    peer = guard.peer
    opened = []
    closed = []
    replacement = None

    def track(path, flags, *args, **kwargs):
        if path == peer.path:
            assert flags == os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            assert peer.lock._is_owned()
        fd = os.open(path, flags, *args, **kwargs)
        if path == peer.path:
            opened.append((fd, threading.get_ident()))
        return fd

    def fail(fd):
        nonlocal replacement
        if not opened or fd != opened[0][0]:
            return os.close(fd)
        closed.append((fd, threading.get_ident()))
        if len(closed) > 1:
            # Protect the replacement and verify the attempt count in the test
            # thread even if the caller suppresses this secondary I/O failure.
            raise OSError("unexpected close retry")
        assert peer.lock._is_owned()
        assert os.lseek(fd, 0, os.SEEK_CUR) == peer.path.stat().st_size > 0
        os.close(fd)
        replacement = os.open(peer.path.parent / "caller", os.O_RDONLY)
        raise OSError("reported failure after close")

    try:
        observed = SimpleNamespace(**{**vars(os), "open": track, "close": fail})
        with guard.source_window("close-error"), patch.object(io, "os", observed):
            reply = guard.client.post(RUNS, json={**value, "request_id": str(uuid4())})
        assert len(closed) == 1
        assert reply.status_code == 503 and reply.json()["code"] == "SCENARIO_STATE_UNAVAILABLE"
        assert replacement is not None and replacement == opened[0][0]
        assert len(opened) == 1 and opened == closed
        assert os.read(replacement, 64) == b"not a scenario or a cleanup target"
    finally:
        if replacement is not None:
            os.close(replacement)
    guard.check("close-error")
    return len(closed)


@contextmanager
def _interrupted_client(app):
    # Lifespan repeats the failed drain. Never let that expected exception
    # hide the primary assertion or a failed database teardown.
    primary = None
    finished = False
    try:
        with TestClient(app, base_url="http://localhost", follow_redirects=False) as client:
            try:
                yield client
            except BaseException as error:
                primary = error
                raise
            finished = True
    except RuntimeError as exc:
        if primary is not None and primary is not exc:
            raise primary from exc
        if not finished or str(exc) != "S02_DRAIN_INCOMPLETE":
            raise
    else:
        raise AssertionError("incomplete drain was not reported on lifespan exit")


def preserve(data, output):
    state = data["case"].removeprefix("preserve-")
    assert state in {"clean", "quarantine", "ready"}
    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    root = output / "source"
    predecessor, versions, ticket = _prepare(root, state)
    observation, _, _ = recovery.inspect_storage(root / "draft.json")
    initial = _image(root)
    settings = {"DDOSPECTOR_SCENARIO_RECOVERY_TICKET": ticket} if ticket else {}
    with patch.dict(os.environ, settings):
        app = create_app(state_path=root / "draft.json")
    peer = app.state.chat.scenarios
    if predecessor is not None:
        assert peer.coordinator is predecessor.coordinator
    first = versions[0]
    value = {
        "request_id": str(uuid4()),
        "mode": "OFFLINE",
        "scenario_id": first["id"],
        "scenario_version": 1,
        "scenario_digest": first["digest"],
    }
    interruptions = []
    with (
        _interrupted_client(app) as client,
        psycopg.connect(**h.connection_parameters(Path(data["socket"])), autocommit=True) as db,
    ):
        guard = Guard(client, versions, initial, ticket, state)
        assert client.portal is not None
        queued, states, quota = _exercise_routes(guard, data, db, value)
        before = snapshot(db)
        attempts = _close_error(guard, value)
        assert snapshot(db) == before
        for trigger in ("cancel", "disconnect", "expiry", "shutdown"):
            request = {**value, "request_id": str(uuid4())}
            name = "cancel-task" if trigger == "cancel" else trigger
            with guard.source_window(name):
                proof, late = client.portal.call(interrupt_capture, app, request, trigger)
            assert late == queued["snapshot"] and snapshot(db) == before
            interruptions.append(proof)
            guard.check(name)
        guard.call("after-shutdown", "GET", RUNS, 503, code="RUN_DB_UNAVAILABLE")
        assert snapshot(db) == before
    assert db.closed and manager().closed and not manager().operations
    assert manager().drain_result == interruptions[-1]["drain"]
    guard.unchanged()
    if state == "quarantine":
        try:
            pending = {"revision": 2, "definition": first["definition"]}
            peer.save(ScenarioInput.model_validate(pending))
        except DraftError as exc:
            assert exc.code == "SCENARIO_STATE_UNAVAILABLE"
        else:
            raise AssertionError("S02 unlocked a quarantined writer")
    else:
        with peer.lock:
            assert peer._admission(observe=True)[1] == ("CLEAN" if ticket is None else "CONSUME")
    guard.unchanged()
    return {
        "phase": observation["phase"],
        "blocked": peer.coordinator.blocked,
        "ticket_present": peer.coordinator.ticket is not None,
        "revision": observation["registry_revision"],
        "files": {
            name: hashlib.sha256(row[-1]).hexdigest() if row[-1] is not None else None
            for name, row in initial.items()
        },
        "versions": [record["version"] for record in versions],
        "quota": quota,
        "states": states,
        "shutdown": manager().drain_result["outcome"],
        "final_drain": manager().drain_result,
        "released": not manager().operations,
        "close_attempts": attempts,
        "checks": guard.checks,
        "source_access": guard.source_access,
        "routes": guard.routes,
        "legacy": guard.baseline,
        "interruptions": interruptions,
    }
