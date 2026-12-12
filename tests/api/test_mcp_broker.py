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

SEEN = []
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
INITIALIZED_STATUS = {"value": 202}
INITIALIZED_BODY = {"value": b""}
INITIALIZED_CONTENT_TYPE: dict[str, str | None] = {"value": None}
SESSION_ID: dict[str, str | None] = {"value": None}
RESPONSE_ID: dict[str, object | None] = {"value": None}


class FixtureServer(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length))
        SEEN.append(body.get("method"))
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
        else:
            result = TOOLS_RESULT["value"]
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
    INITIALIZED_STATUS["value"] = 202
    INITIALIZED_BODY["value"] = b""
    INITIALIZED_CONTENT_TYPE["value"] = None
    SESSION_ID["value"] = None
    RESPONSE_ID["value"] = None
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
    return client.post(f"/api/v1/mcp/servers/{server['id']}/connect",
                       json={"server_id": server["id"], "decision": decision,
                             "confirmed_decision_sha256": confirmation})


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
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = client.post(
        "/api/v1/mcp/servers/different-server/connect",
        json={
            "server_id": server["id"],
            "decision": decision,
            "confirmed_decision_sha256": confirmation,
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
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"
    assert SEEN == ["initialize"]


def test_malformed_initialize_or_tools_result_is_a_protocol_refusal(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], endpoint)

    CAPABILITIES["value"] = []
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"

    CAPABILITIES["value"] = {"tools": {}}
    TOOLS_RESULT["value"] = []
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"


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
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"
    assert SEEN == ["initialize"]


def test_boolean_jsonrpc_response_id_is_not_integer_request_id(
        client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    RESPONSE_ID["value"] = True
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"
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
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"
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
        assert response.status_code == 502
        assert response.json()["code"] == "MCP_PROTOCOL"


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
    assert data["requests_made"] == 3
    assert data["device_control"] == "NOT_IMPLEMENTED"
    assert SEEN == ["initialize", "notifications/initialized", "tools/list"]
    assert resolved == [endpoint]
    # Discovery is not written back: the stored draft still reports no tools.
    assert client.get("/api/v1/workspace").json()["mcp_servers"][0]["tools_count"] == 0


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
    assert response.status_code == 502
    assert response.json()["code"] == "MCP_PROTOCOL"
    assert SEEN == ["initialize"]


def test_unconfirmed_decision_reaches_no_server_under_authority(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, _ = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, "a" * 64)
    assert response.status_code == 409
    assert response.json()["code"] == "MCP_DECISION_NOT_CONFIRMED"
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


def test_tool_invocation_stays_denied_under_authority(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    SEEN.clear()
    response = client.post(f"/api/v1/mcp/servers/{server['id']}/tools/call",
                           json={"name": "read_counter"})
    assert response.status_code == 409
    assert response.json()["code"] == "MCP_TOOL_CALL_NOT_AVAILABLE"
    assert SEEN == []
