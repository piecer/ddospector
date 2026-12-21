"""A12: real HTTP rejection precedence and effect accounting in a private API process."""

import hashlib
import json
import sys
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

RUNS = "/api/v1/offline-runs"
ERRORS = {
    "VALIDATION_ERROR": (422, "Invalid request data."),
    "LIVE_NOT_AVAILABLE": (409, "LIVE execution requires the operator runtime authority."),
    "RUN_BODY_TOO_LARGE": (413, "Offline run request exceeds the 1024-byte limit."),
    "INVALID_FRAMING": (400, "Invalid request framing."),
    "JSON_REQUIRED": (415, "Mutations require application/json with UTF-8 encoding."),
    "METHOD_NOT_ALLOWED": (405, "This method is not supported."),
    "RUN_SOURCE_CONFLICT": (409, "The selected scenario digest does not match."),
    "RUN_SOURCE_NOT_FOUND": (404, "No such scenario version."),
    "RUN_IDEMPOTENCY_CONFLICT": (409, "This request ID is bound to different input."),
}


def observe(app, data):
    """Instrument only this disposable Uvicorn child; do not replace any API response."""
    import psycopg

    from aiddos.api import runtime
    from aiddos.api.scenario_store import ScenarioStore
    from aiddos.runs.lifetime import Manager
    from tools import s02_harness as h

    assert runtime.mode() == "OFFLINE"
    output = Path(data["output"])
    effects, requests, outbound = [], [], []
    native_perform = Manager.perform
    native_connect = psycopg.AsyncConnection.connect
    native_history = ScenarioStore.history

    async def perform(self, *args, **kwargs):
        effects.append("admission")
        return await native_perform(self, *args, **kwargs)

    async def connect(*args, **kwargs):
        effects.append("db")
        assert not args and kwargs == {
            **h.connection_parameters(Path(data["socket"])),
            "autocommit": True,
        }
        return await native_connect(*args, **kwargs)

    def history(self, *args, **kwargs):
        effects.append("source")
        return native_history(self, *args, **kwargs)

    def audit(event, args):
        # Accepted HTTP sockets are not outbound connects. libpq is observed separately.
        if event in {
            "socket.connect",
            "socket.sendto",
            "socket.sendmsg",
            "socket.getaddrinfo",
            "socket.gethostbyname",
            "socket.gethostbyaddr",
            "socket.getnameinfo",
            "subprocess.Popen",
            "os.fork",
            "os.forkpty",
            "os.exec",
            "os.system",
            "os.posix_spawn",
            "os.spawn",
        }:
            outbound.append(event)
            raise RuntimeError("unexpected outbound or child operation")

    sys.addaudithook(audit)
    # Synthetic audit events only: prove the veto without invoking DNS or a socket.
    for event in ("socket.getaddrinfo", "socket.connect", "socket.sendto", "subprocess.Popen"):
        try:
            sys.audit(event)
        except RuntimeError:
            assert outbound == [event]
            outbound.clear()
        else:
            raise AssertionError("audit veto did not fire")

    async def observed(scope, receive, send):
        if scope["type"] == "lifespan":
            try:
                with (
                    patch.object(Manager, "perform", perform),
                    patch.object(psycopg.AsyncConnection, "connect", connect),
                    patch.object(ScenarioStore, "history", history),
                ):
                    await app(scope, receive, send)
            finally:
                trace = {"requests": requests, "effects": effects, "outbound": outbound}
                (output / "trace.json").write_text(json.dumps(trace, indent=2) + "\n")
            return
        assert scope["type"] == "http"
        path = scope["raw_path"].decode("ascii")
        if scope["query_string"]:
            path += "?" + scope["query_string"].decode("ascii")
        requests.append([scope["method"], path, len(effects)])
        await app(scope, receive, send)

    return observed


def rejections(value, run_id):
    """Use a real scenario and a fresh request key, except for deliberate replay checks."""
    from scenario_producer import canonical

    fresh = {**value, "request_id": str(uuid4())}
    live = {**fresh, "mode": "LIVE"}
    raw = canonical(live)
    detail = f"{RUNS}/{run_id}"
    by_request = f"{RUNS}/by-request/{value['request_id']}"
    events, cancel = detail + "/events", detail + "/cancel"
    invalid = "VALIDATION_ERROR"
    denied = "LIVE_NOT_AVAILABLE"
    yield "live-valid", "POST", RUNS, raw, denied
    yield "live-existing-key", "POST", RUNS, {**value, "mode": "LIVE"}, denied
    yield "live-max", "POST", RUNS, raw.ljust(1024), denied
    yield "live-oversize", "POST", RUNS, raw.ljust(1025), "RUN_BODY_TOO_LARGE"
    yield "live-malformed", "POST", RUNS, raw[:-1], invalid
    yield "live-query", "POST", RUNS + "?after=0", live, invalid
    missing = {k: v for k, v in live.items() if k != "request_id"}
    yield "live-missing", "POST", RUNS, missing, invalid
    yield "live-extra", "POST", RUNS, {**live, "task": "offline_manifest_v1"}, invalid
    yield "live-wrong-uuid", "POST", RUNS, {**live, "scenario_id": "bad"}, invalid
    yield "live-wrong-digest", "POST", RUNS, {**live, "scenario_digest": "A" * 64}, invalid
    yield "live-no-json", "POST", RUNS, None, "JSON_REQUIRED"
    yield "live-duplicate", "POST", RUNS, b'{"m\\u006fde":"OFFLINE",' + raw[1:], invalid
    yield "offline-duplicate", "POST", RUNS, b'{"mode":"LIVE",' + canonical(fresh)[1:], invalid
    yield "offline-query", "POST", RUNS + "?extra=1", fresh, invalid
    yield "offline-boolean", "POST", RUNS, {**fresh, "scenario_version": True}, invalid
    yield "offline-keys", "POST", RUNS, {**fresh, "extra": None}, invalid
    yield "offline-bad-mode", "POST", RUNS, {**fresh, "mode": "offline"}, invalid
    yield "offline-uuid", "POST", RUNS, {**fresh, "request_id": "bad"}, invalid
    yield "offline-digest", "POST", RUNS, {**fresh, "scenario_digest": "a" * 63}, invalid
    for name, body in {
        "bom": b"\xef\xbb\xbf" + raw,
        "invalid-utf8": raw.replace(b"LIVE", b"\xff"),
        "surrogate": raw.replace(b"LIVE", b"\\ud800"),
        "trailing": raw + b"{}",
        "deep": b"[" * 33 + raw + b"]" * 33,
    }.items():
        yield name, "POST", RUNS, body, invalid
    for name, token in {
        "boolean": b"true",
        "string": b'"1"',
        "float": b"1.0",
        "exponent": b"1e0",
        "negative-zero": b"-0",
        "unsafe": b"9007199254740992",
        "nonfinite": b"NaN",
        "too-small": b"0",
        "too-large": b"11",
    }.items():
        prefix = b'"scenario_version":'
        changed = raw.replace(prefix + b"1", prefix + token)
        assert changed != raw
        yield "live-" + name, "POST", RUNS, changed, invalid
    for family, path in (("list", RUNS), ("events", events)):
        for reason, query in {
            "zero-prefix": "after=01",
            "encoded": "after=%31",
            "duplicate": "after=0&after=0",
            "zero-limit": "limit=0",
            "unknown": "unknown=1",
            "sign": "after=+1",
            "over-budget": "after=" + "0" * 251,
        }.items():
            yield f"{family}-{reason}", "GET", path + "?" + query, None, invalid
    for family, path in (("detail", detail), ("request", by_request)):
        yield family + "-query", "GET", path + "?limit=1", None, invalid
        yield family + "-body", "GET", path, b"{}", "INVALID_FRAMING"
    for suffix in ("bad", "by-request/bad", "bad/events"):
        yield "id-" + suffix, "GET", RUNS + "/" + suffix, None, invalid
    yield "events-through", "GET", events + "?through=1", None, invalid
    yield "events-limit", "GET", events + "?limit=17", None, invalid
    yield "list-limit", "GET", RUNS + "?limit=21", None, invalid
    yield "list-through", "GET", RUNS + "?through=129", None, invalid
    yield "cancel-query", "POST", cancel + "?after=0", {}, invalid
    yield "cancel-id", "POST", RUNS + "/bad/cancel", {}, invalid
    yield "cancel-keys", "POST", cancel, {"run_id": run_id}, invalid
    yield "cancel-array", "POST", cancel, b"[]", invalid
    yield "cancel-oversize", "POST", cancel, b"{}".ljust(1025), "RUN_BODY_TOO_LARGE"
    for method in ("PUT", "PATCH", "DELETE"):
        yield "method-" + method, method, RUNS, {}, "METHOD_NOT_ALLOWED"
    for name, body in (("empty", b""), ("malformed", b"!"), ("no-json", None), ("valid", live)):
        yield "legacy-" + name, "POST", "/api/v1/runs", body, denied
    for legacy in ("preflight", "validate"):
        yield "legacy-" + legacy, "POST", "/api/v1/live/" + legacy, b"!", denied


def exercise(request, value, queued, data):
    from http_state_probe import connect
    from lease_recovery_probe import snapshot
    from scenario_producer import canonical, digest

    run = queued["run"]
    detail = RUNS + "/" + run["id"]
    state = Path(data["state"])
    registry = state.with_name(state.name + ".scenarios.json")
    source = state.read_bytes(), registry.read_bytes()
    rejected = {}
    with connect(data) as db:
        before = snapshot(db)
        assert list(map(len, before)) == [1, 1, 1, 0, 1]
        ((run_id, key, ordinal, raw, request_hash, captured, snapshot_hash),) = before[0]
        assert str(key) == value["request_id"] and str(run_id) == run["id"] and ordinal == 1
        assert raw == canonical(value) and request_hash == hashlib.sha256(raw).hexdigest()
        assert captured == canonical(queued["snapshot"])
        assert snapshot_hash == digest(queued["snapshot"]) == run["snapshot_digest"]
        assert queued["snapshot"]["digest"] == snapshot_hash
        assert run["request_id"] == value["request_id"] and run["ordinal"] == 1
        scenario = queued["snapshot"]["scenario"]
        assert scenario["digest"] == digest(scenario) == value["scenario_digest"]
        registry_data = json.loads(source[1])
        assert queued["snapshot"]["source_revision"] == registry_data["revision"] == 1
        registered = registry_data["scenarios"][0]["versions"][0]
        assert canonical(scenario) == canonical(registered)
        assert run["scenario_digest"] == value["scenario_digest"]
        assert scenario["id"] == value["scenario_id"] == run["scenario_id"]
        assert scenario["version"] == value["scenario_version"] == run["scenario_version"]
        assert (run_id, 1) == before[2][0][:2] and before[1][0][0] == run_id
        event = {
            "seq": 1,
            "at": run["created_at"],
            "type": "QUEUED",
            "state": "QUEUED",
            "attempt": 0,
            "generation": 0,
            "reason": None,
        }
        assert before[2][0][2] == canonical(event)
        assert before[4] == [(True, 1, 1, 0, 65536)]
        for name, method, path, body, code in rejections(value, run["id"]):
            assert name not in rejected
            status, reply = request(method, path, body, provenance=name)
            expected, message = ERRORS[code]
            assert status == expected and reply == {"code": code, "message": message}, name
            rejected[name] = status
        assert snapshot(db) == before
        # Well-formed controls must reach the database. Do not count these as pre-DB denials.
        bad_digest = "0" * 64 if value["scenario_digest"] != "0" * 64 else "1" * 64
        fresh = {**value, "request_id": str(uuid4())}
        conflict = {**value, "scenario_version": 2}
        mismatch = {**fresh, "scenario_digest": bad_digest}
        for name, method, path, body, code in (
            ("through", "GET", RUNS + "?through=2", None, "VALIDATION_ERROR"),
            ("conflict", "POST", RUNS, conflict, "RUN_IDEMPOTENCY_CONFLICT"),
            ("digest", "POST", RUNS, mismatch, "RUN_SOURCE_CONFLICT"),
            ("version", "POST", RUNS, {**fresh, "scenario_version": 2}, "RUN_SOURCE_NOT_FOUND"),
        ):
            expected, message = ERRORS[code]
            assert request(method, path, body, provenance=name) == (
                expected,
                {"code": code, "message": message},
            ), name
        by_request = RUNS + "/by-request/" + value["request_id"]
        for name, method, path, body in (
            ("replay", "POST", RUNS, raw.ljust(1024)),
            ("readback", "GET", detail, None),
            ("by-request", "GET", by_request, None),
        ):
            status, reply = request(method, path, body, provenance=name)
            assert status == 200 and canonical(reply) == canonical(queued), name
        status, page = request("GET", RUNS + "?through=1&limit=1", provenance="list")
        assert status == 200 and canonical(page["items"]) == canonical([run])
        status, page = request("GET", detail + "/events?limit=1", provenance="events")
        assert status == 200 and page["run_id"] == run["id"]
        assert canonical(page["items"]) == canonical([event])
        assert snapshot(db) == before
    assert source == (state.read_bytes(), registry.read_bytes())
    return rejected, before, {state: source[0], registry: source[1]}


def verify(data, evidence):
    """Join the API child's cumulative counter offsets to the client's actual wire bytes."""
    from http_state_probe import connect
    from lease_recovery_probe import snapshot
    from scenario_producer import canonical

    output = Path(data["output"])
    rejected, before, sources = evidence
    # Check after the real API child exited, not just when the last reply arrived.
    retirement = json.loads((output / "api-exit.json").read_bytes())
    assert retirement["reaped"] and retirement["absent"] and not retirement["rescued"]
    (drain,) = [
        json.loads(line)
        for line in (output / "api-stderr.log").read_bytes().splitlines()
        if b'"s02_api_drain"' in line
    ]
    assert drain["outcome"] == "CLEAN" and drain["retained_operations"] == 0
    with connect(data) as db:
        unchanged = snapshot(db) == before and all(f.read_bytes() == b for f, b in sources.items())
    assert unchanged
    trace = json.loads((output / "trace.json").read_bytes())
    assert not trace["outbound"], trace["outbound"]
    rows, effects = trace["requests"], trace["effects"]
    corpus = output / "producer-corpus/denials-api"
    files = sorted(corpus.glob("*.json"))
    assert len(files) == len(rows) and rows[0][2] == 0
    controls = []
    seen = []
    for i, (file, (method, path, start)) in enumerate(zip(files, rows, strict=True)):
        wire = json.loads(file.read_bytes())
        assert (wire["method"], wire["path"]) == (method, path)
        assert wire["headers"]["content-type"] == "application/json"
        raw = file.with_suffix(".body").read_bytes()
        assert hashlib.sha256(raw).hexdigest() == wire["body_sha256"]
        if path.startswith(RUNS) or wire["status"] >= 400:
            assert raw == canonical(json.loads(raw)), wire["provenance"]
        stop = rows[i + 1][2] if i + 1 < len(rows) else len(effects)
        actual = effects[start:stop]
        name = wire["provenance"]
        if path == RUNS and wire["status"] == 202:
            assert not controls and actual == ["admission", "db", "source"]
            controls = actual
        elif name in rejected:
            assert not actual, (name, actual)
            seen.append(name)
        elif name in {"through", "conflict", "replay", "readback", "by-request", "list", "events"}:
            assert actual == controls[:2], (name, actual)
        elif name in {"digest", "version"}:
            assert actual == controls, (name, actual)
        else:
            assert name == "NATURAL_HTTP_S01_PG" and not actual
    assert controls and seen == list(rejected)
    proof = {
        "rejected": rejected,
        "unchanged": unchanged,
        "outbound": trace["outbound"],
        "controls": controls,
        "quota": before[4][0][1:],
    }
    (output / "denials.json").write_text(json.dumps(proof, indent=2) + "\n")
