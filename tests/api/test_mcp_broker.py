"""The MCP path stays closed without the operator authority, and an admitted connection reads
answers from the actual server. The server here is a test fixture implementing JSON-RPC; it is not
a production MCP server and no tool is invoked."""

import hashlib
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from aiddos.api import mcp_broker
from aiddos.api.errors import DraftError
from aiddos.api.operator_confirmation import ConfirmationRegistry

SEEN = []
SEEN_PATHS = []
FRAMING = {"mode": "json"}
SERVER_INFO: dict[str, object] = {"value": {"name": "fixture-observer", "version": "1.0.0"}}
CAPABILITIES: dict[str, object] = {"value": {"tools": {"listChanged": False}}}
TOOLS_RESULT: dict[str, object] = {
    "value": {"tools": [{
        "name": "read_counter",
        "description": "read only",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    }]}
}
TOOL_CALL_RESULT: dict[str, object] = {
    "value": {"content": [{"type": "text", "text": "counter=0"}], "isError": False}
}
INITIALIZED_STATUS = {"value": 202}
INITIALIZED_BODY = {"value": b""}
INITIALIZED_CONTENT_TYPE: dict[str, str | None] = {"value": None}
SESSION_ID: dict[str, str | None] = {"value": None}
FOLLOW_ON_SESSION_ID: dict[str, str | None] = {"value": None}
RESPONSE_ID: dict[str, object | None] = {"value": None}


class FixtureServer(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length))
        SEEN.append(body.get("method"))
        SEEN_PATHS.append(self.path)
        if body.get("method") == "initialize":
            result = {
                "protocolVersion": "2024-11-05",
                "capabilities": CAPABILITIES["value"],
                "serverInfo": SERVER_INFO["value"],
            }
        elif body.get("method") == "notifications/initialized":
            payload = INITIALIZED_BODY["value"]
            self.send_response(INITIALIZED_STATUS["value"])
            if INITIALIZED_CONTENT_TYPE["value"]:
                self.send_header("Content-Type", INITIALIZED_CONTENT_TYPE["value"])
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        elif body.get("method") == "tools/list":
            result = TOOLS_RESULT["value"]
        else:
            result = TOOL_CALL_RESULT["value"]
        response_id = body.get("id") if RESPONSE_ID["value"] is None else RESPONSE_ID["value"]
        payload = json.dumps({"jsonrpc": "2.0", "id": response_id, "result": result}).encode()
        framing = FRAMING["mode"]
        content_type = {"json": "application/json", "sse": "text/event-stream",
                        "plain_text": "text/plain"}[framing]
        if framing == "sse":
            payload = b"data: " + payload + b"\n\n"
        self.send_response(200)
        if body.get("method") == "initialize" and SESSION_ID["value"] is not None:
            self.send_header("mcp-session-id", SESSION_ID["value"])
        elif body.get("method") != "initialize" and FOLLOW_ON_SESSION_ID["value"] is not None:
            self.send_header("mcp-session-id", FOLLOW_ON_SESSION_ID["value"])
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@pytest.fixture
def endpoint():
    FRAMING["mode"] = "json"
    SERVER_INFO["value"] = {"name": "fixture-observer", "version": "1.0.0"}
    CAPABILITIES["value"] = {"tools": {"listChanged": False}}
    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "description": "read only",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    }]}
    TOOL_CALL_RESULT["value"] = {
        "content": [{"type": "text", "text": "counter=0"}],
        "isError": False,
    }
    INITIALIZED_STATUS["value"] = 202
    INITIALIZED_BODY["value"] = b""
    INITIALIZED_CONTENT_TYPE["value"] = None
    SESSION_ID["value"] = None
    FOLLOW_ON_SESSION_ID["value"] = None
    RESPONSE_ID["value"] = None
    SEEN_PATHS.clear()
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureServer)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}/mcp"
    server.shutdown()
    thread.join(timeout=5)
    server.server_close()


def document(server_id, endpoint_value):
    value = {
        "schema_version": 1,
        "kind": "MCP_CONNECT",
        "server_id": server_id,
        "endpoint": endpoint_value,
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
        "discovery_only": True,
    }
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return value, hashlib.sha256(raw).hexdigest()


def register(client, endpoint_value):
    response = client.post("/api/v1/mcp-servers", json={
        "name": "Observer",
        "endpoint": endpoint_value,
        "transport": "streamable_http",
        "usage_instructions": "Read approved counters only.",
    })
    assert response.status_code == 201
    return response.json()


def connect(client, server, decision, confirmation):
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    )
    if validated.status_code != 200:
        return validated
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    )
    token = receipt.json().get("confirmation_token", "invalid-token")
    if confirmation != hashlib.sha256(mcp_broker.canonical(decision)).hexdigest():
        token = "invalid-token"
    return client.post(
        f"/api/v1/mcp/servers/{server['id']}/connect",
        json={"server_id": server["id"], "decision": decision,
              "confirmation_token": token},
    )


def validated_connect(client, server, decision, *, confirmed_by="operator-1"):
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    )
    assert validated.status_code == 200, validated.json()
    confirmation = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": confirmed_by},
    )
    assert confirmation.status_code == 200, confirmation.json()
    return client.post(
        f"/api/v1/mcp/servers/{server['id']}/connect",
        json={
            "server_id": server["id"],
            "decision": decision,
            "confirmation_token": confirmation.json()["confirmation_token"],
        },
    )


def confirmed_tool_call(client, server, endpoint, *, arguments=None):
    decision = {
        "schema_version": 1,
        "kind": "MCP_TOOL_CALL",
        "server_id": server["id"],
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "arguments": arguments or {},
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
    }
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/validate",
        json={"server_id": server["id"], "decision": decision},
    )
    assert validated.status_code == 200
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    ).json()
    return decision, receipt["confirmation_token"]


def nested_result(depth: int) -> dict:
    value: object = "leaf"
    for _ in range(depth):
        value = {"value": value}
    return {"structuredContent": value}


def exact_result_bytes(size: int) -> dict:
    result = {
        "content": [
            {"type": "text", "text": ""},
            {"type": "text", "text": ""},
        ]
    }
    remaining = size - mcp_broker._portable_json_size(result)
    first = min(32768, remaining)
    second = remaining - first
    assert 0 <= second <= 32768
    result["content"][0]["text"] = "x" * first
    result["content"][1]["text"] = "x" * second
    assert mcp_broker._portable_json_size(result) == size
    return result


class SnapshotStore:
    def __init__(self, server):
        self.server = server

    def snapshot(self):
        return {"mcp_servers": [self.server]}


def test_expanded_persisted_endpoint_fits_connect_and_tool_validation_limits(monkeypatch):
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    endpoint = "http://example.test/" + "%F0%9F%98%80" * 480
    server_id = "00000000-0000-4000-8000-000000000001"
    store = SnapshotStore({
        "id": server_id,
        "endpoint": endpoint,
        "transport": "streamable_http",
    })
    confirmations = ConfirmationRegistry()
    connect_decision = {
        "schema_version": 1, "kind": "MCP_CONNECT", "server_id": server_id,
        "endpoint": endpoint, "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000), "discovery_only": True,
    }
    connect_body = mcp_broker.canonical({"server_id": server_id, "decision": connect_decision})
    assert len(connect_body) <= mcp_broker.MAX_CONNECT_BODY_BYTES
    connected = mcp_broker.validate_connect(store, connect_body, server_id, confirmations)
    assert connected["summary"]["endpoint"] == endpoint

    arguments = {"value": ""}
    arguments["value"] = "x" * (
        mcp_broker.MAX_ARGUMENT_BYTES - mcp_broker._portable_json_size(arguments)
    )
    tool_decision = {
        "schema_version": 1, "kind": "MCP_TOOL_CALL", "server_id": server_id,
        "endpoint": endpoint, "tool_name": "read_counter", "arguments": arguments,
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
    }
    tool_body = mcp_broker.canonical({"server_id": server_id, "decision": tool_decision})
    assert len(tool_body) <= mcp_broker.MAX_TOOL_BODY_BYTES
    validated = mcp_broker.validate_tool_call(store, tool_body, server_id, confirmations)
    assert validated["summary"]["endpoint"] == endpoint
    assert validated["summary"]["arguments"] == arguments


def test_direct_validation_then_operator_confirmation_replaces_manual_hash(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    SEEN.clear()
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    )
    assert validated.status_code == 200
    assert validated.json()["status"] == "VALIDATED"
    assert validated.json()["summary"] == {
        "server_id": server["id"],
        "endpoint": endpoint,
        "discovery_only": True,
        "requests_planned": 3,
    }
    assert SEEN == []

    confirmation = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    )
    assert confirmation.status_code == 200
    response = client.post(
        f"/api/v1/mcp/servers/{server['id']}/connect",
        json={
            "server_id": server["id"],
            "decision": decision,
            "confirmation_token": confirmation.json()["confirmation_token"],
        },
    )
    assert response.status_code == 200
    assert response.json()["status"] == "CONNECTED"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]

    replay = client.post(
        f"/api/v1/mcp/servers/{server['id']}/connect",
        json={
            "server_id": server["id"],
            "decision": decision,
            "confirmation_token": confirmation.json()["confirmation_token"],
        },
    )
    assert replay.status_code == 409
    assert replay.json()["code"] == "OPERATOR_CONFIRMATION_INVALID"


def test_portable_mcp_byte_model_is_stable_for_non_integral_numbers():
    assert mcp_broker._portable_json_size({"value": 0.1, "other": 3.141592653589793}) == 67
    assert mcp_broker._portable_json_size({"value": 1, "other": -12}) == 23


@pytest.mark.parametrize("code", [
    "MCP_TIMEOUT", "MCP_UNAVAILABLE", "MCP_RESPONSE_TOO_LARGE", "MCP_PROTOCOL",
])
def test_connection_failure_after_token_consumption_is_effect_unknown(monkeypatch, code):
    consumed = []

    def failed_open(*_args, before_initialize=None, **_kwargs):
        assert before_initialize is not None
        before_initialize()
        raise DraftError(code)

    monkeypatch.setattr(mcp_broker, "_open_session", failed_open)
    with pytest.raises(DraftError, match="^MCP_CONNECT_EFFECT_UNKNOWN$"):
        mcp_broker._connected_response(
            object(), "server", "https://mcp.example.test/mcp",
            before_initialize=lambda: consumed.append(True),
        )
    assert consumed == [True]


def test_connection_failure_before_token_consumption_retains_stable_code(monkeypatch):
    monkeypatch.setattr(
        mcp_broker,
        "_open_session",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(DraftError("MCP_TIMEOUT")),
    )
    with pytest.raises(DraftError, match="^MCP_TIMEOUT$"):
        mcp_broker._connected_response(
            object(), "server", "https://mcp.example.test/mcp",
            before_initialize=lambda: pytest.fail("must not consume"),
        )


def test_unexpected_connection_exception_after_token_consumption_is_effect_unknown(monkeypatch):
    def failed_open(*_args, before_initialize=None, **_kwargs):
        assert before_initialize is not None
        before_initialize()
        raise RuntimeError("fixture post-consumption failure")

    monkeypatch.setattr(mcp_broker, "_open_session", failed_open)
    with pytest.raises(DraftError, match="^MCP_CONNECT_EFFECT_UNKNOWN$"):
        mcp_broker._connected_response(
            object(), "server", "https://mcp.example.test/mcp",
            before_initialize=lambda: None,
        )


def test_unexpected_connection_tail_exception_after_consumption_is_effect_unknown(monkeypatch):
    def opened(*_args, before_initialize=None, **_kwargs):
        assert before_initialize is not None
        before_initialize()
        return "https://mcp.example.test/mcp", None, None, {}, [], {"tool": {}}

    monkeypatch.setattr(mcp_broker, "_open_session", opened)
    monkeypatch.setattr(
        mcp_broker,
        "_schema_supported",
        lambda *_: (_ for _ in ()).throw(RuntimeError("fixture schema failure")),
    )
    with pytest.raises(DraftError, match="^MCP_CONNECT_EFFECT_UNKNOWN$"):
        mcp_broker._connected_response(
            object(), "server", "https://mcp.example.test/mcp",
            before_initialize=lambda: None,
        )


def test_unexpected_tool_result_exception_after_consumption_is_effect_unknown(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, token = confirmed_tool_call(client, server, endpoint)
    monkeypatch.setattr(
        mcp_broker,
        "_tool_result",
        lambda *_: (_ for _ in ()).throw(RuntimeError("fixture result failure")),
    )
    response = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"


def test_connection_confirmation_actor_mismatch_consumes_no_validation_or_network(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    ).json()
    SEEN.clear()

    mismatch = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "other-operator"},
    )
    assert mismatch.status_code == 409
    assert mismatch.json()["code"] == "OPERATOR_CONFIRMATION_MISMATCH"
    assert SEEN == []

    confirmed = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": decision["confirmed_by"]},
    )
    assert confirmed.status_code == 200
    assert SEEN == []


def test_confirmed_endpoint_path_is_preserved_byte_for_byte(client, endpoint, monkeypatch):
    endpoint_with_slash = endpoint + "/"
    server = register(client, endpoint_with_slash)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], endpoint_with_slash)
    SEEN.clear()
    SEEN_PATHS.clear()

    response = connect(client, server, decision, confirmation)

    assert response.status_code == 200, response.json()
    assert response.json()["endpoint"] == endpoint_with_slash
    assert SEEN_PATHS == ["/mcp/", "/mcp/", "/mcp/"]


def test_pre_effect_store_failure_does_not_consume_connection_token(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    ).json()
    token = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    ).json()["confirmation_token"]
    actual = mcp_broker._stored_server
    failed = {"value": False}

    def unavailable_once(store, server_id):
        if not failed["value"]:
            failed["value"] = True
            raise DraftError("MCP_SERVER_NOT_FOUND")
        return actual(store, server_id)

    monkeypatch.setattr(mcp_broker, "_stored_server", unavailable_once)
    body = {"server_id": server["id"], "decision": decision, "confirmation_token": token}
    refused = client.post(f"/api/v1/mcp/servers/{server['id']}/connect", json=body)
    assert refused.json()["code"] == "MCP_SERVER_NOT_FOUND"
    SEEN.clear()

    retried = client.post(f"/api/v1/mcp/servers/{server['id']}/connect", json=body)

    assert retried.status_code == 200, retried.json()
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_pre_effect_resolution_failure_does_not_consume_connection_token(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    ).json()
    token = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    ).json()["confirmation_token"]
    actual = mcp_broker.resolved_target
    failed = {"value": False}

    def unavailable_once(*args, **kwargs):
        if not failed["value"]:
            failed["value"] = True
            raise DraftError("MCP_UNAVAILABLE")
        return actual(*args, **kwargs)

    monkeypatch.setattr(mcp_broker, "resolved_target", unavailable_once)
    body = {"server_id": server["id"], "decision": decision, "confirmation_token": token}
    SEEN.clear()

    refused = client.post(f"/api/v1/mcp/servers/{server['id']}/connect", json=body)

    assert refused.status_code == 502
    assert refused.json()["code"] == "MCP_UNAVAILABLE"
    assert SEEN == []

    retried = client.post(f"/api/v1/mcp/servers/{server['id']}/connect", json=body)

    assert retried.status_code == 200, retried.json()
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_connection_uses_one_pre_effect_decision_time_check(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        json={"server_id": server["id"], "decision": decision},
    ).json()
    token = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    ).json()["confirmation_token"]
    checks = {"count": 0}

    def boundary_clock():
        checks["count"] += 1
        age_ms = 3_600_000 if checks["count"] == 1 else 3_600_001
        return (decision["confirmed_unix_ms"] + age_ms) * 1_000_000

    monkeypatch.setattr(mcp_broker.time, "time_ns", boundary_clock)
    SEEN.clear()
    response = client.post(
        f"/api/v1/mcp/servers/{server['id']}/connect",
        json={
            "server_id": server["id"],
            "decision": decision,
            "confirmation_token": token,
        },
    )

    assert response.status_code == 200, response.json()
    assert checks["count"] == 1
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_mcp_invalid_unicode_maps_to_context_specific_errors(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SEEN.clear()

    connect_decision, _ = document(server["id"], endpoint)
    connect_decision["confirmed_by"] = "\ud800"
    invalid_connect = client.post(
        f"/api/v1/mcp/servers/{server['id']}/validate",
        content=json.dumps({
            "server_id": server["id"], "decision": connect_decision,
        }).encode(),
        headers={"Content-Type": "application/json"},
    )
    assert invalid_connect.status_code == 422
    assert invalid_connect.json()["code"] == "MCP_DECISION_INVALID"

    tool_decision = {
        "schema_version": 1,
        "kind": "MCP_TOOL_CALL",
        "server_id": server["id"],
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "arguments": {"value": "\ud800"},
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
    }
    invalid_tool = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/validate",
        content=json.dumps({
            "server_id": server["id"], "decision": tool_decision,
        }).encode(),
        headers={"Content-Type": "application/json"},
    )
    assert invalid_tool.status_code == 422
    assert invalid_tool.json()["code"] == "MCP_TOOL_CALL_INVALID"
    assert SEEN == []


def test_mcp_discovery_invalid_unicode_is_protocol_error(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)

    SERVER_INFO["value"] = {"name": "\ud800", "version": "1.0.0"}
    SEEN.clear()
    invalid_info = validated_connect(client, server, decision)
    assert invalid_info.status_code == 503
    assert invalid_info.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize"]

    SERVER_INFO["value"] = {"name": "fixture-observer", "version": "1.0.0"}
    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "inputSchema": {
            "type": "object",
            "title": "\ud800",
            "properties": {},
            "additionalProperties": False,
        },
    }]}
    decision["confirmed_unix_ms"] = int(time.time_ns() // 1_000_000)
    SEEN.clear()
    invalid_schema = validated_connect(client, server, decision)
    assert invalid_schema.status_code == 503
    assert invalid_schema.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_operator_confirmed_tool_call_uses_actual_server_result(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision = {
        "schema_version": 1,
        "kind": "MCP_TOOL_CALL",
        "server_id": server["id"],
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "arguments": {},
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
    }
    SEEN.clear()
    validated = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/validate",
        json={"server_id": server["id"], "decision": decision},
    )
    assert validated.status_code == 200, validated.json()
    assert validated.json()["summary"] == {
        "server_id": server["id"],
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "arguments": {},
        "requests_planned": 4,
    }
    assert SEEN == []
    confirmation = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-1"},
    ).json()
    response = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={
            "server_id": server["id"],
            "decision": decision,
            "confirmation_token": confirmation["confirmation_token"],
        },
    )
    assert response.status_code == 200, response.json()
    assert response.json() == {
        "status": "CALLED",
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "result": TOOL_CALL_RESULT["value"],
        "requests_made": 4,
        "source": "ACTUAL_SERVER_RESPONSE",
        "authority": "OPERATOR_CONFIRMED_TOOL_CALL",
        "device_control": "OPERATOR_CONFIRMED",
    }
    assert SEEN == [
        "initialize", "notifications/initialized", "tools/list", "tools/call"
    ]


def test_tool_validation_preserves_the_full_admitted_argument_boundary(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    arguments = {"value": ""}
    arguments["value"] = "x" * (16384 - len(mcp_broker.canonical(arguments)))
    assert len(mcp_broker.canonical(arguments)) == 16384
    decision = {
        "schema_version": 1,
        "kind": "MCP_TOOL_CALL",
        "server_id": server["id"],
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "arguments": arguments,
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
    }

    accepted = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/validate",
        json={"server_id": server["id"], "decision": decision},
    )

    assert accepted.status_code == 200, accepted.json()
    assert accepted.json()["summary"]["arguments"] == arguments

    decision["arguments"] = {"value": arguments["value"] + "x"}
    refused = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/validate",
        json={"server_id": server["id"], "decision": decision},
    )
    assert refused.status_code == 422
    assert refused.json()["code"] == "MCP_TOOL_CALL_INVALID"


@pytest.mark.parametrize("framing", ["json", "sse"])
def test_tool_result_depth_and_size_contract_is_reachable_on_the_actual_wire(
        client, endpoint, monkeypatch, framing):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    FRAMING["mode"] = framing

    TOOL_CALL_RESULT["value"] = nested_result(63)
    decision, token = confirmed_tool_call(client, server, endpoint)
    accepted_depth = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert accepted_depth.status_code == 200, accepted_depth.json()

    TOOL_CALL_RESULT["value"] = nested_result(64)
    decision, token = confirmed_tool_call(client, server, endpoint)
    rejected_depth = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert rejected_depth.status_code == 503
    assert rejected_depth.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"

    TOOL_CALL_RESULT["value"] = exact_result_bytes(mcp_broker.MAX_RESPONSE_BYTES)
    decision, token = confirmed_tool_call(client, server, endpoint)
    accepted_size = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert accepted_size.status_code == 200, accepted_size.json()

    TOOL_CALL_RESULT["value"] = exact_result_bytes(mcp_broker.MAX_RESPONSE_BYTES + 1)
    decision, token = confirmed_tool_call(client, server, endpoint)
    rejected_size = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert rejected_size.status_code == 503
    assert rejected_size.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"


def test_tool_call_fails_closed_on_schema_constraints_and_incomplete_result(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    invalid_decision = {
        "schema_version": 1,
        "kind": "MCP_TOOL_CALL",
        "server_id": server["id"],
        "endpoint": endpoint,
        "tool_name": "read_counter",
        "arguments": {},
        "confirmed_by": "operator-1",
        "confirmed_unix_ms": int(time.time_ns() // 1_000_000),
    }
    SEEN.clear()
    invalid = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={
            "server_id": server["id"],
            "decision": invalid_decision,
            "confirmation_token": "not-a-confirmation-token",
        },
    )
    assert invalid.status_code == 409
    assert invalid.json()["code"] == "OPERATOR_CONFIRMATION_INVALID"
    assert SEEN == []

    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "inputSchema": {
            "type": "object",
            "properties": {"mode": {"type": "string", "enum": ["read"]}},
            "required": ["mode"],
            "additionalProperties": False,
        },
    }]}
    decision, token = confirmed_tool_call(
        client, server, endpoint, arguments={"mode": "write"}
    )
    SEEN.clear()
    refused = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert refused.status_code == 422
    assert refused.json()["code"] == "MCP_TOOL_CALL_INVALID"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]

    for invalid_unique_items in (0, 1, 0.0, 1.0):
        TOOLS_RESULT["value"] = {"tools": [{
            "name": "read_counter",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "values": {
                        "type": "array",
                        "items": {"type": "number"},
                        "uniqueItems": invalid_unique_items,
                    },
                },
                "required": ["values"],
                "additionalProperties": False,
            },
        }]}
        malformed_decision, malformed_token = confirmed_tool_call(
            client, server, endpoint, arguments={"values": [1, 1]}
        )
        SEEN.clear()
        malformed_schema = client.post(
            f"/api/v1/mcp/servers/{server['id']}/tools/call",
            json={
                "server_id": server["id"],
                "decision": malformed_decision,
                "confirmation_token": malformed_token,
            },
        )
        assert malformed_schema.status_code == 502
        assert malformed_schema.json()["code"] == "MCP_PROTOCOL"
        assert SEEN == ["initialize", "notifications/initialized", "tools/list"]

    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "inputSchema": {
            "type": "object",
            "properties": {
                "values": {
                    "type": "array",
                    "items": {"type": "number"},
                    "uniqueItems": True,
                },
            },
            "required": ["values"],
            "additionalProperties": False,
        },
    }]}
    duplicate_decision, duplicate_token = confirmed_tool_call(
        client, server, endpoint, arguments={"values": [1, 1.0]}
    )
    SEEN.clear()
    duplicate_numbers = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={
            "server_id": server["id"],
            "decision": duplicate_decision,
            "confirmation_token": duplicate_token,
        },
    )
    assert duplicate_numbers.status_code == 422
    assert duplicate_numbers.json()["code"] == "MCP_TOOL_CALL_INVALID"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]

    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "inputSchema": {
            "type": "object",
            "properties": {"mode": {"type": "string", "const": "write"}},
            "required": ["mode"],
            "additionalProperties": False,
        },
    }]}
    SEEN.clear()
    retried = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert retried.status_code == 200
    assert SEEN == [
        "initialize", "notifications/initialized", "tools/list", "tools/call"
    ]

    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "inputSchema": {
            "type": "object",
            "properties": {"optional": {"type": "string", "pattern": "^x$"}},
            "additionalProperties": False,
        },
    }]}
    decision, token = confirmed_tool_call(client, server, endpoint)
    SEEN.clear()
    unsupported = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert unsupported.status_code == 502
    assert unsupported.json()["code"] == "MCP_PROTOCOL"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]

    TOOLS_RESULT["value"] = {"tools": [{
        "name": "read_counter",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    }]}
    TOOL_CALL_RESULT["value"] = {}
    decision, token = confirmed_tool_call(client, server, endpoint)
    SEEN.clear()
    uncertain = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert uncertain.status_code == 503
    assert uncertain.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"
    assert SEEN == [
        "initialize", "notifications/initialized", "tools/list", "tools/call"
    ]

    TOOL_CALL_RESULT["value"] = {
        "content": [{"type": "text", "text": "\ud800"}],
        "isError": False,
    }
    decision, token = confirmed_tool_call(client, server, endpoint)
    SEEN.clear()
    malformed_unicode = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert malformed_unicode.status_code == 503
    assert malformed_unicode.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"
    assert SEEN == [
        "initialize", "notifications/initialized", "tools/list", "tools/call"
    ]

    TOOL_CALL_RESULT["value"] = {
        "content": [{
            "type": "text",
            "text": "ok",
            "annotations": {"audience": ["\ud800"]},
        }],
        "isError": False,
    }
    decision, token = confirmed_tool_call(client, server, endpoint)
    SEEN.clear()
    malformed_annotation = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert malformed_annotation.status_code == 503
    assert malformed_annotation.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"
    assert SEEN == [
        "initialize", "notifications/initialized", "tools/list", "tools/call"
    ]

    for invalid_result in (
        {"content": None, "structuredContent": {"value": "ok"}},
        {"structuredContent": {"value": 2**53}},
    ):
        TOOL_CALL_RESULT["value"] = invalid_result
        decision, token = confirmed_tool_call(client, server, endpoint)
        SEEN.clear()
        rejected = client.post(
            f"/api/v1/mcp/servers/{server['id']}/tools/call",
            json={
                "server_id": server["id"],
                "decision": decision,
                "confirmation_token": token,
            },
        )
        assert rejected.status_code == 503
        assert rejected.json()["code"] == "MCP_TOOL_EFFECT_UNKNOWN"
        assert SEEN == [
            "initialize", "notifications/initialized", "tools/list", "tools/call"
        ]


@pytest.mark.parametrize("invalid_index", [0, 1])
@pytest.mark.parametrize("invalid_schema", [
    {"type": "object", "properties": {}, "required": [[]]},
    {"type": "object", "properties": {}, "title": 1},
    {"type": "object", "properties": {}, "examples": {}},
])
def test_effect_rediscovery_rejects_any_invalid_schema_before_token_consumption(
        client, endpoint, monkeypatch, invalid_index, invalid_schema):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, token = confirmed_tool_call(client, server, endpoint)
    valid = {
        "name": "read_counter",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    }
    invalid = {
        "name": "other_tool" if invalid_index else "read_counter",
        "inputSchema": invalid_schema,
    }
    TOOLS_RESULT["value"] = {
        "tools": [invalid, valid] if invalid_index == 0 else [valid, invalid],
    }
    SEEN.clear()

    refused = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )

    assert refused.status_code == 502
    assert refused.json()["code"] == "MCP_PROTOCOL"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]

    TOOLS_RESULT["value"] = {"tools": [valid]}
    SEEN.clear()
    retried = client.post(
        f"/api/v1/mcp/servers/{server['id']}/tools/call",
        json={"server_id": server["id"], "decision": decision, "confirmation_token": token},
    )
    assert retried.status_code == 200, retried.json()
    assert SEEN == ["initialize", "notifications/initialized", "tools/list", "tools/call"]


def test_closed_authority_denies_before_any_storage_or_network_read(client, state_path, endpoint):
    server = register(client, endpoint)
    decision, confirmation = document(server["id"], endpoint)
    raw = state_path.read_bytes()
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 409
    assert response.json()["code"] == "MCP_CONNECTION_NOT_AVAILABLE"
    # The autouse guard in tests/api/conftest.py fails on any socket connect, so an empty SEEN
    # plus unchanged storage is the evidence that the closed path touched nothing.
    assert state_path.read_bytes() == raw
    assert SEEN == []


def test_invalid_authority_flag_is_closed_before_body_grammar(client, state_path, monkeypatch):
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "yes")
    raw = state_path.read_bytes() if state_path.exists() else None
    response = client.post(
        "/api/v1/mcp/servers/not-read/connect",
        content=b"not-json",
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 409
    assert response.json()["code"] == "MCP_CONNECTION_NOT_AVAILABLE"
    assert (state_path.read_bytes() if state_path.exists() else None) == raw


def test_path_server_must_match_the_envelope_before_any_request(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    SEEN.clear()
    response = client.post(
        "/api/v1/mcp/servers/different-server/validate",
        json={
            "server_id": server["id"],
            "decision": decision,
        },
    )
    assert response.status_code == 409
    assert response.json()["code"] == "MCP_SERVER_PATH_MISMATCH"
    assert SEEN == []


@pytest.mark.parametrize("invalid_version", [True, 1.0])
def test_mcp_decision_requires_an_exact_integer_schema_version(
        client, endpoint, monkeypatch, invalid_version):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    decision["schema_version"] = invalid_version
    raw = json.dumps(
        decision,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode()
    SEEN.clear()
    response = connect(client, server, decision, hashlib.sha256(raw).hexdigest())
    assert response.status_code == 422
    assert response.json()["code"] == "MCP_DECISION_INVALID"
    assert SEEN == []


def test_invalid_server_info_is_not_reported_as_connected(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SERVER_INFO["value"] = None
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize"]


def test_malformed_initialize_or_tools_result_is_a_protocol_refusal(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], endpoint)

    CAPABILITIES["value"] = []
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"

    CAPABILITIES["value"] = {"tools": {}}
    TOOLS_RESULT["value"] = []
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"


@pytest.mark.parametrize("session_id", ["", "é", "x" * 257])
def test_invalid_mcp_session_id_is_a_protocol_refusal_before_follow_on_requests(
        client, endpoint, monkeypatch, session_id):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SESSION_ID["value"] = session_id
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize"]


def test_follow_on_response_cannot_replace_the_initialized_session(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SESSION_ID["value"] = "session-a"
    FOLLOW_ON_SESSION_ID["value"] = "session-b"
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()

    response = connect(client, server, decision, confirmation)

    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_follow_on_response_cannot_introduce_a_session_after_stateless_initialize(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SESSION_ID["value"] = None
    FOLLOW_ON_SESSION_ID["value"] = "session-b"
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()

    response = connect(client, server, decision, confirmation)

    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_boolean_jsonrpc_response_id_is_not_integer_request_id(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    RESPONSE_ID["value"] = True
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize"]


def test_initialized_notification_error_body_is_not_ignored(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    INITIALIZED_STATUS["value"] = 200
    INITIALIZED_CONTENT_TYPE["value"] = "application/json"
    INITIALIZED_BODY["value"] = json.dumps({
        "jsonrpc": "2.0",
        "error": {"code": -32600, "message": "not initialized"},
    }).encode()
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize", "notifications/initialized"]


def test_malformed_or_paginated_tool_list_is_not_connected(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], endpoint)
    for result in (
        {"tools": [{"name": "missing_schema"}]},
        {"tools": [
            {"name": "duplicate", "inputSchema": {"type": "object"}},
            {"name": "duplicate", "inputSchema": {"type": "object"}},
        ]},
        {"tools": [], "nextCursor": "page-2"},
    ):
        TOOLS_RESULT["value"] = result
        response = connect(client, server, decision, confirmation)
        assert response.status_code == 503
        assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"


def test_optional_reference_metadata_is_accepted_but_not_reflected(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SERVER_INFO["value"] = {
        "name": "fixture-observer",
        "version": "1.0.0",
        "title": "Fixture observer",
        "description": "Optional SDK metadata",
        "websiteUrl": "https://example.test/mcp",
    }
    decision, confirmation = document(server["id"], endpoint)
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 200
    assert response.json()["server_info"] == {
        "name": "fixture-observer",
        "version": "1.0.0",
    }


def test_admitted_connection_reads_the_actual_server_answers(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()  # this test intentionally reaches the loopback fixture server
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], endpoint)
    resolved = []
    actual_resolve = mcp_broker.resolved_target

    def resolve_once(*args, **kwargs):
        resolved.append(args[0])
        return actual_resolve(*args, **kwargs)

    monkeypatch.setattr(mcp_broker, "resolved_target", resolve_once)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "CONNECTED"
    assert data["source"] == "ACTUAL_SERVER_RESPONSE"
    assert data["server_info"] == {"name": "fixture-observer", "version": "1.0.0"}
    assert data["tool_names"] == ["read_counter"]
    assert data["tools"] == [{
        "name": "read_counter",
        "input_schema": {
            "type": "object", "properties": {}, "additionalProperties": False,
        },
    }]
    assert data["requests_made"] == 3
    assert data["device_control"] == "NOT_IMPLEMENTED"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]
    assert resolved == [endpoint]
    # Discovery is not written back: the stored draft still reports no tools.
    assert client.get("/api/v1/workspace").json()["mcp_servers"][0]["tools_count"] == 0


@pytest.mark.parametrize("schema", [
    {"type": "integer", "maximum": 2**60},
    {"type": "number", "maximum": float(2**53)},
    {"type": "number", "default": float(2**53)},
    {"type": "object", "properties": {}, "required": [[]]},
    {"type": "object", "properties": {}, "required": [{}]},
    {"type": "string", "description": "\ud800"},
    {"type": "object", "properties": {"x": {"type": "string", "default": "\ud800"}}},
])
def test_discovery_refuses_schemas_that_cannot_be_reflected_exactly(
        client, endpoint, monkeypatch, schema):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    TOOLS_RESULT["value"] = {"tools": [{"name": "unsafe", "inputSchema": schema}]}
    decision, confirmation = document(server["id"], endpoint)

    response = connect(client, server, decision, confirmation)

    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"


def test_discovery_refuses_a_normalized_connection_response_over_the_public_cap(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    tools = []
    for index in range(mcp_broker.MAX_TOOL_ENTRIES):
        prefix = f"tool_{index:03d}_"
        tools.append({
            "name": prefix + "n" * (mcp_broker.MAX_NAME_CHARS - len(prefix)),
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
                "description": "x" * 90,
            },
        })
    TOOLS_RESULT["value"] = {"tools": tools}
    decision, confirmation = document(server["id"], endpoint)

    response = connect(client, server, decision, confirmation)

    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"


def test_sse_framed_answer_is_read_as_the_servers_message(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    FRAMING["mode"] = "sse"
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 200
    assert response.json()["source"] == "ACTUAL_SERVER_RESPONSE"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]


def test_answer_outside_the_agreed_framing_is_a_refusal(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    FRAMING["mode"] = "plain_text"
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 503
    assert response.json()["code"] == "MCP_CONNECT_EFFECT_UNKNOWN"
    assert SEEN == ["initialize"]


def test_unconfirmed_decision_reaches_no_server_under_authority(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, "a" * 64)
    assert response.status_code == 409
    assert response.json()["code"] == "OPERATOR_CONFIRMATION_INVALID"
    assert SEEN == []


def test_decision_for_another_endpoint_is_not_permission(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], "http://127.0.0.1:9999/mcp")
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 409
    assert response.json()["code"] == "MCP_DECISION_MISMATCH"
    assert SEEN == []


def test_unconfirmed_tool_invocation_is_refused_under_authority(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SEEN.clear()
    response = client.post(f"/api/v1/mcp/servers/{server['id']}/tools/call",
                           json={"name": "read_counter"})
    assert response.status_code == 422
    assert response.json()["code"] == "MCP_TOOL_CALL_INVALID"
    assert SEEN == []
