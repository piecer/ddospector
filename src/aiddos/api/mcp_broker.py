"""Operator-confirmed MCP connection: real handshake and discovery, never device control.

Default is closed. The routes answer MCP_CONNECTION_NOT_AVAILABLE until the operator sets the
exact `DDOSPECTOR_MCP_OUTBOUND=1` authority, and a connection additionally requires an operator
decision document that is compared with the operator's separately recorded confirmation. Reading a
document and hashing it is not a confirmation.

One admitted connection makes exactly two requests - `initialize` and `tools/list` - and both
answers must come from the actual server. `tools/call` is not implemented: a tool listing is
discovery, not device control.
"""

import hashlib
import json
import logging
import os
import re
import time
from urllib.parse import urlsplit, urlunsplit

import httpx2

from .encoding import strict_json
from .errors import DraftError

MAX_DECISION_BYTES = 4096
MAX_RESPONSE_BYTES = 65536
MAX_TOOL_ENTRIES = 200
MAX_NAME_CHARS = 64
CONNECT_SECONDS = 3
WRITE_SECONDS = 5
READ_SECONDS = 10
PROTOCOL_VERSION = "2024-11-05"
DECISION_KEYS = {
    "schema_version",
    "kind",
    "server_id",
    "endpoint",
    "confirmed_by",
    "confirmed_unix_ms",
    "discovery_only",
}
_warned = False
ENVELOPE_KEYS = {"server_id", "decision", "confirmed_decision_sha256"}


def authority() -> bool:
    """Closed unless the exact single flag is present for this process."""
    global _warned
    flag = os.environ.get("DDOSPECTOR_MCP_OUTBOUND")
    if flag in (None, "", "0"):
        return False
    if flag != "1":
        raise ValueError("DDOSPECTOR_MCP_OUTBOUND must be 0 or 1")
    if not _warned:
        _warned = True
        logging.getLogger(__name__).warning(
            "OUTBOUND MCP AUTHORITY enabled: two bounded, no-retry, no-proxy JSON-RPC requests "
            "(initialize and tools/list) may be made to the stored literal endpoint under an "
            "operator decision. Tool invocation is not implemented."
        )
    return True


def canonical(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def _decision(value: object) -> dict:
    if not isinstance(value, dict) or set(value) != DECISION_KEYS:
        raise DraftError("MCP_DECISION_INVALID")
    if value["schema_version"] != 1 or value["kind"] != "MCP_CONNECT":
        raise DraftError("MCP_DECISION_INVALID")
    if value["discovery_only"] is not True:
        raise DraftError("MCP_DECISION_INVALID")
    if not isinstance(value["confirmed_by"], str) or not 1 <= len(value["confirmed_by"]) <= 64:
        raise DraftError("MCP_DECISION_INVALID")
    if not isinstance(value["confirmed_unix_ms"], int):
        raise DraftError("MCP_DECISION_INVALID")
    if not 0 <= int(time.time_ns() // 1_000_000) - value["confirmed_unix_ms"] <= 3600000:
        raise DraftError("MCP_DECISION_EXPIRED")
    return value


def handle(store, raw: bytes) -> dict:
    """The authority check precedes any storage read, so a closed path touches nothing."""
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    if len(raw) > MAX_DECISION_BYTES:
        raise DraftError("MCP_DECISION_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("MCP_DECISION_INVALID") from None
    if not isinstance(envelope, dict) or set(envelope) != ENVELOPE_KEYS:
        raise DraftError("MCP_DECISION_INVALID")
    confirmation = envelope["confirmed_decision_sha256"]
    if not isinstance(confirmation, str) or not re.fullmatch(r"[0-9a-f]{64}", confirmation):
        raise DraftError("MCP_DECISION_INVALID")
    decision = _decision(envelope["decision"])
    return connect(store, envelope["server_id"], decision, confirmation)


def pinned_origin(endpoint: str) -> str:
    url = urlsplit(endpoint)
    return urlunsplit((url.scheme, url.netloc, url.path.rstrip("/"), "", ""))


def message(raw: bytes, content_type: str) -> dict:
    """A streamable HTTP server may answer with JSON or with one SSE event; both are read,
    neither is guessed."""
    try:
        if content_type == "application/json":
            data = strict_json(raw)
        else:
            text = raw.decode("utf-8", errors="strict")
            events = [line for line in text.split("\n") if line.startswith("data:")]
            if len(events) != 1:
                raise ValueError
            data = strict_json(events[0][5:].strip().encode("utf-8"))
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("MCP_PROTOCOL") from None
    if not isinstance(data, dict) or data.get("jsonrpc") != "2.0":
        raise DraftError("MCP_PROTOCOL")
    if "error" in data:
        raise DraftError("MCP_PROTOCOL")
    return data


def request(origin: str, body: dict, expected_id: int, session: str | None = None):
    headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
    if session:
        # Streamable HTTP keeps one session across the admitted requests; a second request
        # without the returned session id is refused by the server.
        headers["mcp-session-id"] = session
    limits = httpx2.Limits(max_connections=1, max_keepalive_connections=0)
    transport = httpx2.HTTPTransport(trust_env=False, retries=0, limits=limits)
    timeout = httpx2.Timeout(
        connect=CONNECT_SECONDS, write=WRITE_SECONDS, read=READ_SECONDS, pool=CONNECT_SECONDS
    )
    try:
        with httpx2.Client(
            transport=transport, trust_env=False, timeout=timeout, follow_redirects=False
        ) as client, client.stream("POST", origin, json=body, headers=headers) as response:
            chunks = []
            total = 0
            for chunk in response.iter_bytes():
                total += len(chunk)
                if total > MAX_RESPONSE_BYTES:
                    raise DraftError("MCP_RESPONSE_TOO_LARGE")
                chunks.append(chunk)
            status, content_type = response.status_code, response.headers.get(
                "content-type", ""
            ).split(";")[0]
            returned_session = response.headers.get("mcp-session-id")
    except httpx2.TimeoutException:
        raise DraftError("MCP_TIMEOUT") from None
    except httpx2.HTTPError:
        raise DraftError("MCP_UNAVAILABLE") from None
    if not 200 <= status < 300:
        raise DraftError("MCP_UNAVAILABLE")
    if content_type not in {"application/json", "text/event-stream"}:
        raise DraftError("MCP_PROTOCOL")
    data = message(b"".join(chunks), content_type)
    if data.get("id") != expected_id:
        raise DraftError("MCP_PROTOCOL")
    return data, returned_session


def connect(store, server_id: str, decision: dict, confirmation: str) -> dict:
    """One admitted connection: the actual server's answers, or a refusal."""
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    decision = _decision(decision)
    if confirmation != hashlib.sha256(canonical(decision)).hexdigest():
        raise DraftError("MCP_DECISION_NOT_CONFIRMED")
    server = next((entry for entry in store.snapshot()["mcp_servers"] if entry["id"] == server_id),
                  None)
    if server is None:
        raise DraftError("MCP_SERVER_NOT_FOUND")
    # A confirmed decision for a different endpoint is not permission for this one.
    if decision["server_id"] != server_id or decision["endpoint"] != server["endpoint"]:
        raise DraftError("MCP_DECISION_MISMATCH")
    if server["transport"] != "streamable_http":
        raise DraftError("MCP_TRANSPORT_NOT_IMPLEMENTED")

    origin = pinned_origin(server["endpoint"])
    initialized, session = request(origin, {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "ddospector", "version": "0.1.0-ui"},
        },
    }, 1)
    result = initialized.get("result")
    if not isinstance(result, dict) or result.get("protocolVersion") != PROTOCOL_VERSION:
        raise DraftError("MCP_PROTOCOL")
    listed, _ = request(origin, {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                        2, session)
    tools = listed.get("result", {}).get("tools")
    if not isinstance(tools, list) or len(tools) > MAX_TOOL_ENTRIES:
        raise DraftError("MCP_PROTOCOL")
    names = []
    for tool in tools:
        if not isinstance(tool, dict) or not isinstance(tool.get("name"), str) or not re.fullmatch(
            r"[A-Za-z0-9_.-]{1,64}", tool["name"]
        ):
            raise DraftError("MCP_PROTOCOL")
        names.append(tool["name"])
    return {
        "status": "CONNECTED",
        "endpoint": origin,
        "server_info": result.get("serverInfo"),
        "tools_discovered": len(names),
        "tool_names": names,
        "requests_made": 2,
        "session": session,
        "source": "ACTUAL_SERVER_RESPONSE",
        "authority": "OPERATOR_CONFIRMED_CONNECTION",
        "device_control": "NOT_IMPLEMENTED",
    }


def tool_call_not_available() -> None:
    raise DraftError("MCP_TOOL_CALL_NOT_AVAILABLE")
