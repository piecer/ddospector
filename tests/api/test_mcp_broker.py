"""The MCP path stays closed without the operator authority, and an admitted connection reads
answers from the actual server. The server here is a test fixture implementing JSON-RPC; it is not
a production MCP server and no tool is invoked."""

import hashlib
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

SEEN = []
FRAMING = {"mode": "json"}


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
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "fixture-observer", "version": "1.0.0"},
            }
        else:
            result = {"tools": [{"name": "read_counter", "description": "read only"}]}
        payload = json.dumps({"jsonrpc": "2.0", "id": body.get("id"), "result": result}).encode()
        framing = FRAMING["mode"]
        content_type = {"json": "application/json", "sse": "text/event-stream",
                        "plain_text": "text/plain"}[framing]
        if framing == "sse":
            payload = b"data: " + payload + b"\n\n"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@pytest.fixture
def endpoint():
    FRAMING["mode"] = "json"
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


def test_admitted_connection_reads_the_actual_server_answers(client, endpoint, monkeypatch):
    server = register(client, endpoint)
    monkeypatch.undo()  # this test intentionally reaches the loopback fixture server
    monkeypatch.setenv("DDOSPECTOR_MCP_OUTBOUND", "1")
    decision, confirmation = document(server["id"], endpoint)
    SEEN.clear()
    response = connect(client, server, decision, confirmation)
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "CONNECTED"
    assert data["source"] == "ACTUAL_SERVER_RESPONSE"
    assert data["server_info"] == {"name": "fixture-observer", "version": "1.0.0"}
    assert data["tool_names"] == ["read_counter"]
    assert data["requests_made"] == 2
    assert data["device_control"] == "NOT_IMPLEMENTED"
    assert SEEN == ["initialize", "tools/list"]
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
    assert SEEN == ["initialize", "tools/list"]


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
