"""Operator-confirmed MCP connection: real handshake and discovery, never device control.

Default is closed. The routes answer MCP_CONNECTION_NOT_AVAILABLE until the operator sets the
exact `DDOSPECTOR_MCP_OUTBOUND=1` authority, and a connection additionally requires an operator
decision document that is compared with the operator's separately recorded confirmation. Reading a
document and hashing it is not a confirmation.

Three admitted requests perform `initialize`, `notifications/initialized` and `tools/list`; the
returned metadata and tool list must come from the actual server. `tools/call` is not implemented: a
tool listing is discovery, not device control.
"""

import hashlib
import json
import logging
import re
import time
from urllib.parse import urlsplit, urlunsplit

import httpx2

from . import runtime
from .encoding import strict_json
from .errors import DraftError
from .outbound_deadline import outbound_deadline
from .outbound_target import resolved_target
from .outbound_target import stream as outbound_stream

MAX_DECISION_BYTES = 4096
MAX_RESPONSE_BYTES = 65536
MAX_TOOL_ENTRIES = 200
MAX_NAME_CHARS = 64
MAX_SESSION_CHARS = 256
CONNECT_SECONDS = 3
WRITE_SECONDS = 5
READ_SECONDS = 10
OVERALL_SECONDS = 12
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


def request_authority() -> bool:
    """Fail closed unless the exact single process flag is present."""
    return runtime.admitted("DDOSPECTOR_MCP_OUTBOUND")


def authority() -> bool:
    """Report the admitted authority and emit one warning for the process."""
    global _warned
    if not request_authority():
        return False
    if not _warned:
        _warned = True
        logging.getLogger(__name__).warning(
            "OUTBOUND MCP AUTHORITY enabled: three bounded, no-retry, no-proxy JSON-RPC "
            "requests (initialize, notifications/initialized and tools/list) may be made to the "
            "stored literal endpoint under an operator decision. Tool invocation is not "
            "implemented."
        )
    return True


def canonical(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def _decision(value: object) -> dict:
    if not isinstance(value, dict) or set(value) != DECISION_KEYS:
        raise DraftError("MCP_DECISION_INVALID")
    if type(value["schema_version"]) is not int or value["schema_version"] != 1 \
            or value["kind"] != "MCP_CONNECT":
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


def handle(store, raw: bytes, route_server_id: str | None = None) -> dict:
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
    if route_server_id is not None and envelope["server_id"] != route_server_id:
        raise DraftError("MCP_SERVER_PATH_MISMATCH")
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


def session_id(value: str | None) -> str | None:
    if value is not None and re.fullmatch(
        rf"[!-~]{{1,{MAX_SESSION_CHARS}}}", value
    ) is None:
        raise DraftError("MCP_PROTOCOL")
    return value


def request(origin: str, body: dict, expected_id: int | None, session: str | None = None,
            resolved=None):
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
        ) as client, outbound_deadline(client, OVERALL_SECONDS):
            if resolved is None:
                response_context = outbound_stream(
                    client,
                    "POST",
                    origin,
                    headers=headers,
                    json=body,
                    timeout_code="MCP_TIMEOUT",
                    unavailable_code="MCP_UNAVAILABLE",
                )
            else:
                target, host, extensions = resolved
                response_context = client.stream(
                    "POST",
                    target,
                    headers={**headers, **host},
                    extensions=extensions,
                    json=body,
                )
            with response_context as response:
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
    returned_session = session_id(returned_session)
    if expected_id is None:
        if status not in {202, 204} or b"".join(chunks):
            raise DraftError("MCP_PROTOCOL")
        return None, returned_session
    if content_type not in {"application/json", "text/event-stream"}:
        raise DraftError("MCP_PROTOCOL")
    data = message(b"".join(chunks), content_type)
    if type(data.get("id")) is not int or data["id"] != expected_id:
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
    resolved = resolved_target(origin, "MCP_TIMEOUT", "MCP_UNAVAILABLE")
    initialized, session = request(origin, {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "ddospector", "version": "0.1.0-ui"},
        },
    }, 1, resolved=resolved)
    result = initialized.get("result")
    if (
        not isinstance(result, dict)
        or result.get("protocolVersion") != PROTOCOL_VERSION
        or not isinstance(result.get("capabilities"), dict)
    ):
        raise DraftError("MCP_PROTOCOL")
    server_info = result.get("serverInfo")
    if (
        not isinstance(server_info, dict)
        or not isinstance(server_info.get("name"), str)
        or not isinstance(server_info.get("version"), str)
        or not 1 <= len(server_info["name"]) <= MAX_NAME_CHARS
        or not 1 <= len(server_info["version"]) <= MAX_NAME_CHARS
        or len(json.dumps(server_info, ensure_ascii=False, separators=(",", ":")).encode()) > 4096
    ):
        raise DraftError("MCP_PROTOCOL")
    reported_server_info = {
        "name": server_info["name"],
        "version": server_info["version"],
    }
    request(
        origin,
        {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
        None,
        session,
        resolved,
    )
    listed, _ = request(
        origin,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        2,
        session,
        resolved,
    )
    listed_result = listed.get("result")
    if not isinstance(listed_result, dict):
        raise DraftError("MCP_PROTOCOL")
    tools = listed_result.get("tools")
    if (
        not isinstance(tools, list)
        or len(tools) > MAX_TOOL_ENTRIES
        or listed_result.get("nextCursor") not in (None, "")
    ):
        raise DraftError("MCP_PROTOCOL")
    names = []
    for tool in tools:
        schema = tool.get("inputSchema") if isinstance(tool, dict) else None
        if (
            not isinstance(tool, dict)
            or not isinstance(tool.get("name"), str)
            or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", tool["name"])
            or not isinstance(schema, dict)
            or schema.get("type") != "object"
            or len(json.dumps(schema, ensure_ascii=False, separators=(",", ":")).encode()) > 16384
        ):
            raise DraftError("MCP_PROTOCOL")
        names.append(tool["name"])
    if len(names) != len(set(names)):
        raise DraftError("MCP_PROTOCOL")
    return {
        "status": "CONNECTED",
        "endpoint": origin,
        "server_info": reported_server_info,
        "tools_discovered": len(names),
        "tool_names": names,
        "requests_made": 3,
        "session": session,
        "source": "ACTUAL_SERVER_RESPONSE",
        "authority": "OPERATOR_CONFIRMED_CONNECTION",
        "device_control": "NOT_IMPLEMENTED",
    }


def tool_call_not_available() -> None:
    raise DraftError("MCP_TOOL_CALL_NOT_AVAILABLE")
