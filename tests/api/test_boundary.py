import asyncio
import json
from uuid import uuid4

import pytest

from aiddos.api.app import create_app

TARGET = {"name": "Lab", "address": "localhost", "kind": "DUT"}
LIMIT = 256 * 1024
CAPABILITY_BODY_CASES = [
    (
        "/api/v1/operator-confirmations/validation-1",
        1024,
        None,
        "OPERATOR_CONFIRMATION_INVALID",
        409,
        "operator_confirm",
        {"confirmed": True, "confirmed_by": "operator"},
    ),
    (
        "/api/v1/mcp/servers/server-1/connect",
        12288,
        "DDOSPECTOR_MCP_OUTBOUND",
        "MCP_DECISION_TOO_LARGE",
        413,
        "mcp_connect",
        {},
    ),
    (
        "/api/v1/mcp/servers/server-1/validate",
        12288,
        "DDOSPECTOR_MCP_OUTBOUND",
        "MCP_DECISION_TOO_LARGE",
        413,
        "mcp_validate",
        {},
    ),
    (
        "/api/v1/mcp/servers/server-1/tools/validate",
        32768,
        "DDOSPECTOR_MCP_OUTBOUND",
        "MCP_DECISION_TOO_LARGE",
        413,
        "mcp_tool_validate",
        {},
    ),
    (
        "/api/v1/mcp/servers/server-1/tools/call",
        32768,
        "DDOSPECTOR_MCP_OUTBOUND",
        "MCP_DECISION_TOO_LARGE",
        413,
        "mcp_tool_call",
        {},
    ),
    (
        "/api/v1/ai/inference",
        65536,
        "DDOSPECTOR_AI_OUTBOUND",
        "AI_INFER_REQUEST_TOO_LARGE",
        413,
        "ai_infer",
        {},
    ),
]


@pytest.mark.parametrize(
    "origin",
    [
        "https://evil.example",
        "null",
        "http://localhost:5174",
        "http://localhost:5173.evil",
        "http://127.0.0.1:5173/",
        "http://localhost:5173/path",
        "https://localhost:5173",
    ],
)
def test_untrusted_origins_are_rejected_without_mutation(client, state_path, origin):
    response = client.post("/api/v1/targets", json=TARGET, headers={"Origin": origin})
    assert response.status_code == 403
    assert response.json()["code"] == "ORIGIN_NOT_ALLOWED"
    assert "access-control-allow-origin" not in response.headers
    assert not state_path.exists()


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "[::1]"])
@pytest.mark.parametrize("port", [5173, 5175, 5180, 5182])
def test_exact_development_origins_support_mutation_and_preflight(client, host, port):
    origin = f"http://{host}:{port}"
    preflight = client.options(
        "/api/v1/targets",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert preflight.status_code == 204
    assert preflight.headers["access-control-allow-origin"] == origin
    assert preflight.headers["vary"] == "Origin"
    assert "access-control-allow-credentials" not in preflight.headers
    response = client.post("/api/v1/targets", json=TARGET, headers={"Origin": origin})
    assert response.status_code == 201
    assert response.headers["access-control-allow-origin"] == origin


def test_allowed_origin_can_preflight_only_the_live_discard_delete(client):
    origin = "http://localhost:5173"
    allowed = client.options(
        "/api/v1/live/preflight/state-1",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "DELETE",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert allowed.status_code == 204
    assert "DELETE" in allowed.headers["access-control-allow-methods"]

    refused = client.options(
        "/api/v1/ai/settings",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "DELETE",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert refused.status_code == 403
    assert refused.json()["code"] == "ORIGIN_NOT_ALLOWED"


@pytest.mark.parametrize(
    "content_type",
    [
        None,
        "text/plain",
        "application/x-www-form-urlencoded",
        "application/jsonp",
        "application/json; charset=utf-16",
    ],
)
def test_mutations_require_utf8_json(client, state_path, content_type):
    headers = {} if content_type is None else {"Content-Type": content_type}
    response = client.post("/api/v1/targets", content=json.dumps(TARGET), headers=headers)
    assert response.status_code == 415
    assert response.json()["code"] == "JSON_REQUIRED"
    assert not state_path.exists()


@pytest.mark.parametrize(
    "headers,code,status",
    [
        ({"Host": "evil.example"}, "HOST_NOT_ALLOWED", 403),
        ({"Sec-Fetch-Site": "cross-site"}, "ORIGIN_NOT_ALLOWED", 403),
        ({"Content-Encoding": "gzip"}, "UNSUPPORTED_ENCODING", 415),
        ({"Content-Length": "-1"}, "INVALID_FRAMING", 400),
        ({"Content-Length": "bad"}, "INVALID_FRAMING", 400),
        ({"Content-Length": str(LIMIT + 1)}, "BODY_TOO_LARGE", 413),
    ],
)
def test_transport_rejections_are_sanitized_and_have_no_writes(
    client, state_path, headers, code, status
):
    response = client.post("/api/v1/targets", json=TARGET, headers=headers)
    assert response.status_code == status
    assert response.json()["code"] == code
    assert not state_path.exists()


@pytest.mark.parametrize(
    "body",
    [
        b'{"name":"first","name":"second","address":"localhost","kind":"DUT"}',
        b'{"goal":"Review","locale":"en","extra":{"x":1,"x":2}}',
        b'{"name": NaN}',
        b'{"name": Infinity}',
        b"\xff",
        b"{",
        b"[" * 2000 + b"]" * 2000,
    ],
)
def test_json_grammar_and_nesting_are_bounded_before_admission(client, state_path, body):
    response = client.post(
        "/api/v1/targets", content=body, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_ERROR"
    assert not state_path.exists()


def test_body_byte_boundary_is_inclusive(client, state_path):
    raw = json.dumps(TARGET).encode()
    response = client.post(
        "/api/v1/targets",
        content=raw + b" " * (LIMIT - len(raw)),
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    assert response.status_code == 201
    before = state_path.read_bytes()
    response = client.post(
        "/api/v1/targets", content=b" " * (LIMIT + 1), headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 413
    assert state_path.read_bytes() == before


def asgi_request(app, chunks, headers, delay=0, path="/api/v1/targets", method="POST"):
    messages = []
    reads = 0

    async def receive():
        nonlocal reads
        reads += 1
        if delay:
            await asyncio.sleep(delay)
        if reads <= len(chunks):
            return {
                "type": "http.request",
                "body": chunks[reads - 1],
                "more_body": reads < len(chunks),
            }
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "root_path": "",
        "headers": [(b"host", b"localhost"), (b"content-type", b"application/json"), *headers],
        "client": ("127.0.0.1", 12345),
        "server": ("localhost", 80),
    }
    asyncio.run(app(scope, receive, send))
    return messages, reads


@pytest.mark.parametrize("flag", [None, "0", " 1"])
def test_s02_closed_route_order_and_source_isolation(state_path, monkeypatch, flag):
    """A refusal is not an OFFLINE admission or a request to open S01 history."""
    from aiddos.api import ai_probe, live_api, runs
    from aiddos.api.scenario_store import ScenarioStore
    from aiddos.api.store import DraftStore

    for name in ("DDOSPECTOR_LIVE_OUTBOUND", "DDOSPECTOR_AI_OUTBOUND"):
        monkeypatch.delenv(name, raising=False)
    for suffix in ("RUN_DB_SOCKET", "SCENARIO_RECOVERY_TICKET"):
        for prefix in ("DDOSPECTOR", "AIDDOS"):
            monkeypatch.delenv(f"{prefix}_{suffix}", raising=False)
    app = create_app(state_path=state_path)
    # Exercise the request boundary, not the separate startup checks.
    if flag is not None:
        for name in ("DDOSPECTOR_LIVE_OUTBOUND", "DDOSPECTOR_AI_OUTBOUND"):
            monkeypatch.setenv(name, flag)

    def forbidden(*args, **kwargs):
        pytest.fail("rejected request reached a store, admission or outbound handler")

    monkeypatch.setattr(DraftStore, "_read", forbidden)
    monkeypatch.setattr(DraftStore, "_write", forbidden)
    monkeypatch.setattr(ScenarioStore, "history", forbidden)
    monkeypatch.setattr(runs, "manager", forbidden)
    monkeypatch.setattr(ai_probe, "handle", forbidden)
    monkeypatch.setattr(live_api, "execute", forbidden)
    live = {
        "request_id": str(uuid4()), "mode": "LIVE", "scenario_id": str(uuid4()),
        "scenario_version": 1, "scenario_digest": "a" * 64,
    }
    disabled = "LIVE execution requires the operator runtime authority."
    ai = "AI connection tests and model discovery are unavailable in this draft workspace."
    agent = "Agent execution is unavailable; preview is not inference."
    for path, body, reads, status, code, message in [
        ("runs", b"", 0, 409, "LIVE_NOT_AVAILABLE", disabled),
        ("runs", b"{", 0, 409, "LIVE_NOT_AVAILABLE", disabled),
        ("ai-settings/test", b"{", 0, 409, "AI_CONNECTION_NOT_AVAILABLE", ai),
        ("ai-settings/models", b"{", 0, 409, "AI_CONNECTION_NOT_AVAILABLE", ai),
        ("agent/execute", b"{", 0, 409, "AGENT_EXECUTION_NOT_AVAILABLE", agent),
        ("offline-runs", b'{"mode":"LIVE"}', 1, 422, "VALIDATION_ERROR", "Invalid request data."),
        ("offline-runs", json.dumps(live).encode(), 1, 409, "LIVE_NOT_AVAILABLE", disabled),
    ]:
        messages, received = asgi_request(app, [body], [], path="/api/v1/" + path)
        assert (received, messages[0]["status"]) == (reads, status), path
        payload = b"".join(m.get("body", b"") for m in messages)
        assert json.loads(payload) == {"code": code, "message": message}, path
    assert not list(state_path.parent.iterdir())


@pytest.mark.parametrize(
    "path,code",
    [
        ("/api/v1/live/preflight", "LIVE_NOT_AVAILABLE"),
        ("/api/v1/live/validate", "LIVE_NOT_AVAILABLE"),
        ("/api/v1/runs", "LIVE_NOT_AVAILABLE"),
        ("/api/v1/mcp/servers/server-1/connect", "MCP_CONNECTION_NOT_AVAILABLE"),
        ("/api/v1/mcp/servers/server-1/validate", "MCP_CONNECTION_NOT_AVAILABLE"),
        ("/api/v1/mcp/servers/server-1/tools/validate", "MCP_CONNECTION_NOT_AVAILABLE"),
        ("/api/v1/mcp/servers/server-1/tools/call", "MCP_CONNECTION_NOT_AVAILABLE"),
    ],
)
def test_closed_outbound_authority_refuses_before_receiving_body(
    state_path, monkeypatch, path, code
):
    for name in ("DDOSPECTOR_LIVE_OUTBOUND", "DDOSPECTOR_MCP_OUTBOUND"):
        monkeypatch.delenv(name, raising=False)
    messages, reads = asgi_request(
        create_app(state_path=state_path),
        [b"{" * 1024, b"must-not-be-read"],
        [],
        path=path,
    )
    body = b"".join(message.get("body", b"") for message in messages)
    assert messages[0]["status"] == 409
    assert json.loads(body)["code"] == code
    assert reads == 0
    assert not state_path.exists()


@pytest.mark.parametrize(
    "path",
    ["/api/v1/live/preflight", "/api/v1/live/validate", "/api/v1/runs"],
)
def test_open_live_boundary_applies_capability_limit_before_json_grammar(
        state_path, monkeypatch, path):
    monkeypatch.setenv("DDOSPECTOR_LIVE_OUTBOUND", "1")
    body = b"{" * 65537
    messages, reads = asgi_request(
        create_app(state_path=state_path),
        [body, b"must-not-be-read"],
        [(b"content-length", str(len(body)).encode())],
        path=path,
    )
    payload = b"".join(message.get("body", b"") for message in messages)
    assert messages[0]["status"] == 413
    assert json.loads(payload)["code"] == "LIVE_REQUEST_TOO_LARGE"
    assert reads == 0
    assert not state_path.exists()


def test_open_live_discard_boundary_accepts_exact_capability_limit(
        client, monkeypatch):
    from aiddos.api import live_api

    monkeypatch.setenv("DDOSPECTOR_LIVE_OUTBOUND", "1")
    monkeypatch.setattr(
        live_api,
        "discard",
        lambda raw, state_ref: {"accepted": len(raw), "state_ref": state_ref},
    )
    encoded = b'{"state_ref":"state-1","st_dev":1,"st_ino":1}'
    body = encoded + b" " * (65536 - len(encoded))

    response = client.request(
        "DELETE",
        "/api/v1/live/preflight/state-1",
        content=body,
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 200
    assert response.json() == {"accepted": 65536, "state_ref": "state-1"}


@pytest.mark.parametrize(
    "headers,chunks,expected_reads",
    [
        ([(b"content-length", b"65537")], [b"{" * 65537, b"must-not-be-read"], 0),
        ([(b"transfer-encoding", b"chunked")], [b"{" * 65536, b"{", b"must-not-be-read"], 2),
    ],
)
def test_open_live_discard_boundary_rejects_plus_one_before_handler(
        state_path, monkeypatch, headers, chunks, expected_reads):
    from aiddos.api import live_api

    monkeypatch.setenv("DDOSPECTOR_LIVE_OUTBOUND", "1")
    called = []
    monkeypatch.setattr(live_api, "discard", lambda *args: called.append(args))

    messages, reads = asgi_request(
        create_app(state_path=state_path),
        chunks,
        headers,
        path="/api/v1/live/preflight/state-1",
        method="DELETE",
    )

    payload = b"".join(message.get("body", b"") for message in messages)
    assert messages[0]["status"] == 413
    assert json.loads(payload)["code"] == "LIVE_REQUEST_TOO_LARGE"
    assert reads == expected_reads
    assert called == []
    assert not state_path.exists()


def _stub_capability_handler(monkeypatch, name):
    from aiddos.api import ai_inference, mcp_broker, operator_confirmation

    if name == "operator_confirm":
        monkeypatch.setattr(
            operator_confirmation.ConfirmationRegistry,
            "confirm",
            lambda *args, **kwargs: {"accepted": True},
        )
        return
    module, attribute = {
        "mcp_connect": (mcp_broker, "handle"),
        "mcp_validate": (mcp_broker, "validate_connect"),
        "mcp_tool_validate": (mcp_broker, "validate_tool_call"),
        "mcp_tool_call": (mcp_broker, "handle_tool_call"),
        "ai_infer": (ai_inference, "handle"),
    }[name]
    monkeypatch.setattr(module, attribute, lambda *args, **kwargs: {"accepted": True})


@pytest.mark.parametrize(
    "path,limit,authority,excess,status,handler,value",
    CAPABILITY_BODY_CASES,
)
def test_open_capability_boundary_accepts_exact_route_limit(
        client, monkeypatch, path, limit, authority, excess, status, handler, value):
    del excess, status
    if authority is not None:
        monkeypatch.setenv(authority, "1")
    _stub_capability_handler(monkeypatch, handler)
    encoded = json.dumps(value, separators=(",", ":")).encode()
    body = encoded + b" " * (limit - len(encoded))

    response = client.post(path, content=body, headers={"Content-Type": "application/json"})

    assert response.status_code == 200
    assert response.json() == {"accepted": True}


@pytest.mark.parametrize(
    "path,limit,authority,excess,status,handler,value",
    CAPABILITY_BODY_CASES,
)
def test_open_capability_boundary_rejects_plus_one_before_read_or_handler(
        state_path, monkeypatch, path, limit, authority, excess, status, handler, value):
    del handler, value
    if authority is not None:
        monkeypatch.setenv(authority, "1")
    body = b"{" * (limit + 1)

    messages, reads = asgi_request(
        create_app(state_path=state_path),
        [body, b"must-not-be-read"],
        [(b"content-length", str(len(body)).encode())],
        path=path,
    )

    payload = b"".join(message.get("body", b"") for message in messages)
    assert messages[0]["status"] == status
    assert json.loads(payload)["code"] == excess
    assert reads == 0
    assert not state_path.exists()


def test_unexpected_failures_are_fixed_json_without_exception_text(client, state_path, monkeypatch):
    from aiddos.api.store import DraftStore

    def broken_snapshot(self):
        raise RuntimeError("private-secret /home/operator/storage.json")

    monkeypatch.setattr(DraftStore, "snapshot", broken_snapshot)
    response = client.get("/api/v1/workspace")
    assert response.status_code == 500
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == {
        "code": "INTERNAL_ERROR",
        "message": "The draft service could not complete the request.",
    }
    assert not state_path.exists()


def test_unknown_routes_methods_and_docs_have_sanitized_failures(client):
    assert client.get("/api/v1/missing").json().get("code") == "NOT_FOUND"
    assert (
        client.request("DELETE", "/api/v1/targets", json={}).json()["code"] == "METHOD_NOT_ALLOWED"
    )
    assert client.get("/docs").status_code == 404
    assert client.get("/redoc").status_code == 404


@pytest.mark.parametrize(
    "case,status,code,expected_reads",
    [
        ("declared-oversize", 413, "RUN_BODY_TOO_LARGE", 0),
        ("streamed-oversize", 413, "RUN_BODY_TOO_LARGE", 2),
        ("length-mismatch", 400, "INVALID_FRAMING", 2),
        ("exact-frames", 409, "LIVE_NOT_AVAILABLE", 4096),
        ("excess-frames", 413, "RUN_BODY_TOO_LARGE", 4096),
        ("legacy-oversize", 409, "LIVE_NOT_AVAILABLE", 0),
    ],
)
def test_offline_rejection_read_boundary(
    state_path, monkeypatch, case, status, code, expected_reads
):
    # Frame boundaries are observable at ASGI receive, not reliably over HTTP.
    monkeypatch.delenv("DDOSPECTOR_LIVE_OUTBOUND", raising=False)
    value = {
        "request_id": str(uuid4()),
        "mode": "LIVE",
        "scenario_id": str(uuid4()),
        "scenario_version": 1,
        "scenario_digest": "a" * 64,
    }
    raw = json.dumps(value).encode().ljust(1024)
    path = "/api/v1/offline-runs"
    headers = []
    if case in {"declared-oversize", "legacy-oversize"}:
        if case == "legacy-oversize":
            path = "/api/v1/runs"
        headers = [(b"content-length", b"1025")]
        chunks = [raw, b" "]
    elif case == "streamed-oversize":
        chunks = [raw, b" ", b"must-not-be-read"]
    elif case == "length-mismatch":
        headers = [(b"content-length", b"1023")]
        chunks = [raw[:-1], raw[-1:]]
    else:
        chunks = [b""] * (4095 if case == "exact-frames" else 4096) + [raw]
    messages, reads = asgi_request(create_app(state_path=state_path), chunks, headers, path=path)
    assert reads == expected_reads
    assert messages[0]["status"] == status
    assert json.loads(messages[1]["body"])["code"] == code
    assert not state_path.exists()


def test_empty_frame_flood_is_bounded_without_drain(state_path):
    messages, reads = asgi_request(create_app(state_path=state_path), [b""] * 4097, [])
    assert messages[0]["status"] == 413
    assert reads <= 4096
    assert not state_path.exists()


def test_body_receive_has_a_total_deadline(state_path, monkeypatch):
    from aiddos.api import boundary

    monkeypatch.setattr(boundary, "BODY_TIMEOUT_SECONDS", 0.01, raising=False)
    messages, reads = asgi_request(create_app(state_path=state_path), [b"{}"], [], delay=0.03)
    assert messages[0]["status"] == 408
    assert reads == 1
    assert not state_path.exists()


@pytest.mark.parametrize(
    "headers,expected_reads",
    [
        ([(b"content-length", str(LIMIT + 1).encode())], 0),
        ([], 2),
        ([(b"content-length", b"1")], 2),
        ([(b"transfer-encoding", b"chunked")], 2),
    ],
)
def test_asgi_body_limit_stops_reading_before_downstream_or_drain(
    state_path, headers, expected_reads
):
    messages, reads = asgi_request(
        create_app(state_path=state_path), [b" " * LIMIT, b"x", b"must-not-be-read"], headers
    )
    assert messages[0]["status"] == 413
    assert reads == expected_reads
    assert not state_path.exists()


@pytest.mark.parametrize(
    "headers",
    [
        [(b"origin", b"http://localhost:5173"), (b"origin", b"http://evil.example")],
        [(b"content-length", b"1"), (b"content-length", b"2")],
        [(b"transfer-encoding", b"gzip")],
        [(b"transfer-encoding", b"chunked"), (b"content-length", b"1")],
    ],
)
def test_ambiguous_framing_and_duplicate_security_headers_are_rejected_before_read(
    state_path, headers
):
    messages, reads = asgi_request(create_app(state_path=state_path), [b"{}"], headers)
    assert messages[0]["status"] in {400, 403}
    assert reads == 0
    assert not state_path.exists()
