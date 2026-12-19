"""Operator-confirmed MCP discovery and one scoped tool call.

Default is closed. The routes answer MCP_CONNECTION_NOT_AVAILABLE until the operator sets the
exact `DDOSPECTOR_MCP_OUTBOUND=1` authority, and a connection additionally requires an operator
decision document that is compared with the operator's separately recorded confirmation. Reading a
document and hashing it is not a confirmation.

Three admitted requests perform discovery. A separately validated and confirmed tool decision may
perform one fourth `tools/call` request after its arguments match the advertised input schema.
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
from .validation import canonical_http_endpoint

MAX_PERSISTED_ENDPOINT_BYTES = 6144
MAX_ARGUMENT_BYTES = 16384
MAX_CONNECT_BODY_BYTES = 12 * 1024
MAX_TOOL_BODY_BYTES = 32 * 1024
MAX_CONNECT_SUMMARY_BYTES = 8 * 1024
MAX_TOOL_SUMMARY_BYTES = 28 * 1024
MAX_RESPONSE_BYTES = 65536
MAX_PEER_RESPONSE_BYTES = 512 * 1024
MAX_PEER_RESPONSE_DEPTH = 68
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
LEGACY_ENVELOPE_KEYS = {"server_id", "decision", "confirmed_decision_sha256"}
TOKEN_ENVELOPE_KEYS = {"server_id", "decision", "confirmation_token"}
VALIDATE_KEYS = {"server_id", "decision"}
TOOL_CALL_KEYS = {
    "schema_version", "kind", "server_id", "endpoint", "tool_name", "arguments",
    "confirmed_by", "confirmed_unix_ms",
}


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
            "OUTBOUND MCP AUTHORITY enabled: bounded, no-retry, no-proxy discovery or one "
            "separately validated and operator-confirmed tools/call may be made to the stored "
            "literal endpoint."
        )
    return True


def canonical(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False).encode("utf-8")


def _canonical(value, code: str) -> bytes:
    try:
        return canonical(value)
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise DraftError(code) from None


def _encoded_size(value, code: str) -> int:
    try:
        return _portable_json_size(value)
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise DraftError(code) from None


def _portable_string_size(value: str) -> int:
    size = 2
    for character in value:
        codepoint = ord(character)
        if 0xD800 <= codepoint <= 0xDFFF:
            raise UnicodeError("JSON strings require Unicode scalar values")
        if character in {'"', "\\"}:
            size += 2
        elif codepoint <= 0x1F:
            size += 6
        else:
            size += len(character.encode("utf-8"))
    return size


def _portable_json_size(value, depth=0) -> int:
    if depth > 64:
        raise ValueError("Portable JSON nesting limit exceeded")
    if value is None:
        return 4
    if type(value) is bool:
        return 4 if value else 5
    if type(value) is int:
        if not -(2**53 - 1) <= value <= 2**53 - 1:
            raise ValueError("Unsafe JSON integer")
        return len(str(value))
    if type(value) is float:
        if value != value or value in {float("inf"), float("-inf")}:
            raise ValueError("Non-finite JSON number")
        if value.is_integer():
            integer = int(value)
            if not -(2**53 - 1) <= integer <= 2**53 - 1:
                raise ValueError("Unsafe JSON integer")
            return len(str(integer))
        return 24
    if type(value) is str:
        return _portable_string_size(value)
    if isinstance(value, list):
        return 2 + max(0, len(value) - 1) + sum(
            _portable_json_size(item, depth + 1) for item in value
        )
    if isinstance(value, dict):
        if not all(type(key) is str for key in value):
            raise ValueError("JSON object keys must be strings")
        return 2 + max(0, len(value) - 1) + sum(
            _portable_string_size(key) + 1 + _portable_json_size(item, depth + 1)
            for key, item in value.items()
        )
    raise ValueError("Unsupported JSON value")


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
    _canonical(value, "MCP_DECISION_INVALID")
    if not 0 <= int(time.time_ns() // 1_000_000) - value["confirmed_unix_ms"] <= 3600000:
        raise DraftError("MCP_DECISION_EXPIRED")
    return value


def _tool_decision(value: object) -> dict:
    if not isinstance(value, dict) or set(value) != TOOL_CALL_KEYS:
        raise DraftError("MCP_TOOL_CALL_INVALID")
    if type(value["schema_version"]) is not int or value["schema_version"] != 1 \
            or value["kind"] != "MCP_TOOL_CALL":
        raise DraftError("MCP_TOOL_CALL_INVALID")
    if (
        not isinstance(value["server_id"], str)
        or not isinstance(value["endpoint"], str)
        or not isinstance(value["tool_name"], str)
        or re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", value["tool_name"]) is None
        or not isinstance(value["arguments"], dict)
        or not isinstance(value["confirmed_by"], str)
        or not 1 <= len(value["confirmed_by"]) <= 64
        or type(value["confirmed_unix_ms"]) is not int
    ):
        raise DraftError("MCP_TOOL_CALL_INVALID")
    if _encoded_size(value["arguments"], "MCP_TOOL_CALL_INVALID") > 16384:
        raise DraftError("MCP_TOOL_CALL_INVALID")
    _canonical(value, "MCP_TOOL_CALL_INVALID")
    age = int(time.time_ns() // 1_000_000) - value["confirmed_unix_ms"]
    if not 0 <= age <= 3600000:
        raise DraftError("MCP_DECISION_EXPIRED")
    return value


def _binding(server_id: str, decision: dict) -> str:
    return hashlib.sha256(_canonical({
        "kind": "MCP_CONNECT",
        "server_id": server_id,
        "decision": decision,
    }, "MCP_DECISION_INVALID")).hexdigest()


def _tool_binding(server_id: str, decision: dict) -> str:
    return hashlib.sha256(_canonical({
        "kind": "MCP_TOOL_CALL",
        "server_id": server_id,
        "decision": decision,
    }, "MCP_TOOL_CALL_INVALID")).hexdigest()


def _stored_server(store, server_id: str) -> dict:
    effect_lookup = getattr(store, "effect_mcp_server", None)
    if effect_lookup is not None:
        return effect_lookup(server_id)
    server = next(
        (entry for entry in store.snapshot()["mcp_servers"] if entry["id"] == server_id),
        None,
    )
    if server is None:
        raise DraftError("MCP_SERVER_NOT_FOUND")
    return server


def validate_connect(store, raw: bytes, route_server_id: str, confirmations) -> dict:
    """Validate locally and return a confirmation request; perform no network I/O."""
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    if len(raw) > MAX_CONNECT_BODY_BYTES:
        raise DraftError("MCP_DECISION_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("MCP_DECISION_INVALID") from None
    if not isinstance(envelope, dict) or set(envelope) != VALIDATE_KEYS:
        raise DraftError("MCP_DECISION_INVALID")
    if envelope["server_id"] != route_server_id:
        raise DraftError("MCP_SERVER_PATH_MISMATCH")
    decision = _decision(envelope["decision"])
    server = _stored_server(store, route_server_id)
    if decision["server_id"] != route_server_id or decision["endpoint"] != server["endpoint"]:
        raise DraftError("MCP_DECISION_MISMATCH")
    if server["transport"] != "streamable_http":
        raise DraftError("MCP_TRANSPORT_NOT_IMPLEMENTED")
    return confirmations.validate(
        kind="MCP_CONNECT",
        binding=_binding(route_server_id, decision),
        expected_confirmed_by=decision["confirmed_by"],
        max_summary_bytes=MAX_CONNECT_SUMMARY_BYTES,
        summary={
            "server_id": route_server_id,
            "endpoint": server["endpoint"],
            "discovery_only": True,
            "requests_planned": 3,
        },
    )


def validate_tool_call(store, raw: bytes, route_server_id: str, confirmations) -> dict:
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    if len(raw) > MAX_TOOL_BODY_BYTES:
        raise DraftError("MCP_DECISION_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("MCP_TOOL_CALL_INVALID") from None
    if not isinstance(envelope, dict) or set(envelope) != VALIDATE_KEYS:
        raise DraftError("MCP_TOOL_CALL_INVALID")
    if envelope["server_id"] != route_server_id:
        raise DraftError("MCP_SERVER_PATH_MISMATCH")
    decision = _tool_decision(envelope["decision"])
    server = _stored_server(store, route_server_id)
    if decision["server_id"] != route_server_id or decision["endpoint"] != server["endpoint"]:
        raise DraftError("MCP_DECISION_MISMATCH")
    if server["transport"] != "streamable_http":
        raise DraftError("MCP_TRANSPORT_NOT_IMPLEMENTED")
    return confirmations.validate(
        kind="MCP_TOOL_CALL",
        binding=_tool_binding(route_server_id, decision),
        expected_confirmed_by=decision["confirmed_by"],
        max_summary_bytes=MAX_TOOL_SUMMARY_BYTES,
        summary={
            "server_id": route_server_id,
            "endpoint": server["endpoint"],
            "tool_name": decision["tool_name"],
            "arguments": decision["arguments"],
            "requests_planned": 4,
        },
    )


def handle(store, raw: bytes, route_server_id: str | None = None, confirmations=None) -> dict:
    """The authority check precedes any storage read, so a closed path touches nothing."""
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    if len(raw) > MAX_CONNECT_BODY_BYTES:
        raise DraftError("MCP_DECISION_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("MCP_DECISION_INVALID") from None
    permitted = (
        {frozenset(TOKEN_ENVELOPE_KEYS)}
        if confirmations is not None
        else {frozenset(LEGACY_ENVELOPE_KEYS)}
    )
    if not isinstance(envelope, dict) or frozenset(envelope) not in permitted:
        raise DraftError("MCP_DECISION_INVALID")
    if route_server_id is not None and envelope["server_id"] != route_server_id:
        raise DraftError("MCP_SERVER_PATH_MISMATCH")
    decision = _decision(envelope["decision"])
    stored_server = None
    before_initialize = None
    if "confirmation_token" in envelope:
        if confirmations is None or not isinstance(envelope["confirmation_token"], str):
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        confirmations.verify(
            envelope["confirmation_token"],
            kind="MCP_CONNECT",
            binding=_binding(envelope["server_id"], decision),
        )
        stored_server = _stored_server(store, envelope["server_id"])
        if decision["endpoint"] != stored_server["endpoint"]:
            raise DraftError("MCP_DECISION_MISMATCH")
        if stored_server["transport"] != "streamable_http":
            raise DraftError("MCP_TRANSPORT_NOT_IMPLEMENTED")
        def consume_confirmation():
            confirmations.consume(
                envelope["confirmation_token"],
                kind="MCP_CONNECT",
                binding=_binding(envelope["server_id"], decision),
            )

        before_initialize = consume_confirmation
        confirmation = hashlib.sha256(_canonical(decision, "MCP_DECISION_INVALID")).hexdigest()
    else:
        confirmation = envelope["confirmed_decision_sha256"]
        if not isinstance(confirmation, str) or not re.fullmatch(r"[0-9a-f]{64}", confirmation):
            raise DraftError("MCP_DECISION_INVALID")
    if stored_server is not None:
        return _connected_response(
            store,
            envelope["server_id"],
            decision["endpoint"],
            stored_server=stored_server,
            before_initialize=before_initialize,
        )
    return connect(store, envelope["server_id"], decision, confirmation)


def pinned_origin(endpoint: str) -> str:
    url = urlsplit(endpoint)
    return urlunsplit((url.scheme, url.netloc, url.path, "", ""))


def message(raw: bytes, content_type: str) -> dict:
    """A streamable HTTP server may answer with JSON or with one SSE event; both are read,
    neither is guessed."""
    try:
        if content_type == "application/json":
            data = strict_json(raw, max_depth=MAX_PEER_RESPONSE_DEPTH)
        else:
            text = raw.decode("utf-8", errors="strict")
            events = [line for line in text.split("\n") if line.startswith("data:")]
            if len(events) != 1:
                raise ValueError
            data = strict_json(
                events[0][5:].strip().encode("utf-8"),
                max_depth=MAX_PEER_RESPONSE_DEPTH,
            )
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
                    if total > MAX_PEER_RESPONSE_BYTES:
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
    if (body.get("method") != "initialize" and returned_session is not None
            and returned_session != session):
        raise DraftError("MCP_PROTOCOL")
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


def _open_session(
    store, server_id: str, endpoint: str, *, stored_server=None, before_initialize=None
):
    server = _stored_server(store, server_id) if stored_server is None else stored_server
    if endpoint != server["endpoint"]:
        raise DraftError("MCP_DECISION_MISMATCH")
    if server["transport"] != "streamable_http":
        raise DraftError("MCP_TRANSPORT_NOT_IMPLEMENTED")
    try:
        canonical_http_endpoint(server["endpoint"])
    except ValueError:
        raise DraftError("MCP_DECISION_INVALID") from None
    origin = pinned_origin(server["endpoint"])
    resolved = resolved_target(origin, "MCP_TIMEOUT", "MCP_UNAVAILABLE")
    if before_initialize is not None:
        before_initialize()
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
        or _encoded_size(server_info, "MCP_PROTOCOL") > 4096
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
    advertised = {}
    for tool in tools:
        schema = tool.get("inputSchema") if isinstance(tool, dict) else None
        if (
            not isinstance(tool, dict)
            or not isinstance(tool.get("name"), str)
            or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", tool["name"])
            or not isinstance(schema, dict)
            or schema.get("type") != "object"
            or _encoded_size(schema, "MCP_PROTOCOL") > 16384
        ):
            raise DraftError("MCP_PROTOCOL")
        names.append(tool["name"])
        advertised[tool["name"]] = schema
    if len(names) != len(set(names)):
        raise DraftError("MCP_PROTOCOL")
    return origin, resolved, session, reported_server_info, names, advertised


def connect(
    store, server_id: str, decision: dict, confirmation: str, *, stored_server=None
) -> dict:
    """One admitted connection: the actual server's answers, or a refusal."""
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    decision = _decision(decision)
    if confirmation != hashlib.sha256(_canonical(decision, "MCP_DECISION_INVALID")).hexdigest():
        raise DraftError("MCP_DECISION_NOT_CONFIRMED")
    if decision["server_id"] != server_id:
        raise DraftError("MCP_DECISION_MISMATCH")
    return _connected_response(
        store, server_id, decision["endpoint"], stored_server=stored_server
    )


def _connected_response(
    store, server_id: str, endpoint: str, *, stored_server=None, before_initialize=None
) -> dict:
    consumed = False

    def dispatch_boundary():
        nonlocal consumed
        if before_initialize is not None:
            before_initialize()
            consumed = True

    try:
        origin, _resolved, session, reported_server_info, names, advertised = _open_session(
            store,
            server_id,
            endpoint,
            stored_server=stored_server,
            before_initialize=dispatch_boundary if before_initialize is not None else None,
        )
    except Exception as failure:
        if consumed:
            raise DraftError("MCP_CONNECT_EFFECT_UNKNOWN") from None
        if isinstance(failure, DraftError):
            raise
        raise
    try:
        supported = all(_schema_supported(schema) for schema in advertised.values())
        if not supported:
            raise DraftError("MCP_PROTOCOL")
        response = {
            "status": "CONNECTED",
            "endpoint": origin,
            "server_info": reported_server_info,
            "tools_discovered": len(names),
            "tool_names": names,
            "tools": [
                {"name": name, "input_schema": advertised[name]}
                for name in names
            ],
            "requests_made": 3,
            "session": session,
            "source": "ACTUAL_SERVER_RESPONSE",
            "authority": "OPERATOR_CONFIRMED_CONNECTION",
            "device_control": "NOT_IMPLEMENTED",
        }
        if _encoded_size(response, "MCP_PROTOCOL") > MAX_RESPONSE_BYTES:
            raise DraftError("MCP_RESPONSE_TOO_LARGE")
        return response
    except Exception:
        if consumed:
            raise DraftError("MCP_CONNECT_EFFECT_UNKNOWN") from None
        raise


_SCHEMA_METADATA = {"title", "description", "default", "examples"}
_SCHEMA_KEYS = {
    "object": {"type", "properties", "required", "additionalProperties",
               "minProperties", "maxProperties"},
    "array": {"type", "items", "minItems", "maxItems", "uniqueItems"},
    "string": {"type", "minLength", "maxLength"},
    "number": {"type", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"},
    "integer": {"type", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"},
    "boolean": {"type"},
    "null": {"type"},
}


def _same_json_value(left, right) -> bool:
    if left is None or right is None:
        return left is None and right is None
    if type(left) is bool or type(right) is bool:
        return type(left) is bool and type(right) is bool and left == right
    if type(left) in {int, float} or type(right) in {int, float}:
        return type(left) in {int, float} and type(right) in {int, float} and left == right
    if isinstance(left, str) or isinstance(right, str):
        return isinstance(left, str) and isinstance(right, str) and left == right
    if isinstance(left, list) or isinstance(right, list):
        return (
            isinstance(left, list)
            and isinstance(right, list)
            and len(left) == len(right)
            and all(_same_json_value(a, b) for a, b in zip(left, right, strict=True))
        )
    if isinstance(left, dict) or isinstance(right, dict):
        return (
            isinstance(left, dict)
            and isinstance(right, dict)
            and set(left) == set(right)
            and all(_same_json_value(left[key], right[key]) for key in left)
        )
    return False


def _same_json(left, right) -> bool:
    try:
        canonical(left)
        canonical(right)
    except (TypeError, ValueError, UnicodeError, RecursionError):
        return False
    return _same_json_value(left, right)


def _bounded_integer(value, minimum=0):
    return type(value) is int and minimum <= value <= 16384


def _portable_schema_value(value, depth=0):
    if depth > 8:
        return False
    if value is None or type(value) is bool:
        return True
    if type(value) is int:
        return -(2**53 - 1) <= value <= 2**53 - 1
    if type(value) is float:
        return (
            value == value
            and value not in {float("inf"), float("-inf")}
            and (not value.is_integer() or -(2**53 - 1) <= value <= 2**53 - 1)
        )
    if type(value) is str:
        try:
            value.encode("utf-8")
        except UnicodeError:
            return False
        return True
    if isinstance(value, list):
        return all(_portable_schema_value(item, depth + 1) for item in value)
    if isinstance(value, dict):
        return all(
            isinstance(key, str)
            and _portable_schema_value(key, depth + 1)
            and _portable_schema_value(item, depth + 1)
            for key, item in value.items()
        )
    return False


def _portable_result_value(value, depth=0):
    if depth > 64:
        return False
    if value is None or type(value) is bool:
        return True
    if type(value) is int:
        return -(2**53 - 1) <= value <= 2**53 - 1
    if type(value) is float:
        return (
            value == value
            and value not in {float("inf"), float("-inf")}
            and (not value.is_integer() or -(2**53 - 1) <= value <= 2**53 - 1)
        )
    if type(value) is str:
        try:
            value.encode("utf-8")
        except UnicodeError:
            return False
        return True
    if isinstance(value, list):
        return all(_portable_result_value(item, depth + 1) for item in value)
    if isinstance(value, dict):
        return all(
            type(key) is str
            and _portable_result_value(key, depth + 1)
            and _portable_result_value(item, depth + 1)
            for key, item in value.items()
        )
    return False


def _schema_metadata_supported(schema, depth: int) -> bool:
    if any(
        key in schema and (
            type(schema[key]) is not str
            or not _portable_schema_value(schema[key], depth + 1)
        )
        for key in ("title", "description")
    ):
        return False
    if "examples" in schema and (
        not isinstance(schema["examples"], list)
        or not all(_portable_schema_value(item, depth + 1) for item in schema["examples"])
    ):
        return False
    return all(
        key not in schema or _portable_schema_value(schema[key], depth + 1)
        for key in ("default", "enum", "const")
    )


def _schema_supported(schema, depth=0) -> bool:
    if depth > 8 or not isinstance(schema, dict):
        return False
    expected = schema.get("type")
    if expected not in _SCHEMA_KEYS:
        return False
    allowed = _SCHEMA_KEYS[expected] | _SCHEMA_METADATA | {"enum", "const"}
    if not set(schema) <= allowed:
        return False
    if "enum" in schema and (
        not isinstance(schema["enum"], list)
        or not 1 <= len(schema["enum"]) <= 128
    ):
        return False
    if not _schema_metadata_supported(schema, depth):
        return False
    if expected in {"number", "integer"}:
        return all(
            key not in schema or (
                type(schema[key]) in {int, float}
                and _portable_schema_value(schema[key], depth + 1)
            )
            for key in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum")
        )
    if expected == "string":
        return all(
            key not in schema or _bounded_integer(schema[key])
            for key in ("minLength", "maxLength")
        )
    if expected == "array":
        unique_items = schema.get("uniqueItems", False)
        if any(
            key in schema and not _bounded_integer(schema[key])
            for key in ("minItems", "maxItems")
        ) or type(unique_items) is not bool:
            return False
        return _schema_supported(schema.get("items"), depth + 1)
    if expected == "object":
        properties = schema.get("properties", {})
        required = schema.get("required", [])
        additional = schema.get("additionalProperties", True)
        valid_required = (
            isinstance(required, list)
            and all(type(name) is str and _portable_schema_value(name) for name in required)
        )
        if (
            not isinstance(properties, dict)
            or not valid_required
            or len(required) != len(set(required))
            or not all(name in properties for name in required)
            or type(additional) is not bool
            or any(
                key in schema and not _bounded_integer(schema[key])
                for key in ("minProperties", "maxProperties")
            )
        ):
            return False
        return all(
            isinstance(name, str) and _schema_supported(rule, depth + 1)
            for name, rule in properties.items()
        )
    return True


def _schema_match(schema, value, depth=0) -> bool:
    if depth > 8 or not isinstance(schema, dict):
        return False
    expected = schema.get("type")
    if expected not in _SCHEMA_KEYS:
        return False
    allowed = _SCHEMA_KEYS[expected] | _SCHEMA_METADATA | {"enum", "const"}
    if not set(schema) <= allowed:
        return False
    if not _schema_metadata_supported(schema, depth):
        return False
    if "enum" in schema:
        if not isinstance(schema["enum"], list) or not schema["enum"]:
            return False
        if not any(_same_json(item, value) for item in schema["enum"]):
            return False
    if "const" in schema and not _same_json(schema["const"], value):
        return False
    if expected == "null":
        return value is None
    if expected == "boolean":
        return type(value) is bool
    if expected in {"number", "integer"}:
        if expected == "integer":
            if type(value) is not int:
                return False
        elif type(value) not in {int, float}:
            return False
        for key in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"):
            if key in schema and type(schema[key]) not in {int, float}:
                return False
        return (
            ("minimum" not in schema or value >= schema["minimum"])
            and ("maximum" not in schema or value <= schema["maximum"])
            and ("exclusiveMinimum" not in schema or value > schema["exclusiveMinimum"])
            and ("exclusiveMaximum" not in schema or value < schema["exclusiveMaximum"])
        )
    if expected == "string":
        if not isinstance(value, str):
            return False
        minimum = schema.get("minLength", 0)
        maximum = schema.get("maxLength", 16384)
        return (
            _bounded_integer(minimum)
            and _bounded_integer(maximum)
            and minimum <= len(value) <= maximum
        )
    if expected == "array":
        if not isinstance(value, list):
            return False
        minimum = schema.get("minItems", 0)
        maximum = schema.get("maxItems", 128)
        unique_items = schema.get("uniqueItems", False)
        if not _bounded_integer(minimum) or not _bounded_integer(maximum) \
                or not minimum <= len(value) <= maximum:
            return False
        if type(unique_items) is not bool:
            return False
        if unique_items and any(
            _same_json(item, previous)
            for index, item in enumerate(value)
            for previous in value[:index]
        ):
            return False
        item_schema = schema.get("items")
        if not isinstance(item_schema, dict):
            return False
        return all(_schema_match(item_schema, item, depth + 1) for item in value)
    if not isinstance(value, dict):
        return False
    properties = schema.get("properties", {})
    required = schema.get("required", [])
    additional = schema.get("additionalProperties", True)
    minimum = schema.get("minProperties", 0)
    maximum = schema.get("maxProperties", 128)
    valid_required = (
        isinstance(required, list)
        and all(type(name) is str and _portable_schema_value(name) for name in required)
    )
    if (
        not isinstance(properties, dict)
        or not valid_required
        or len(required) != len(set(required))
        or not all(name in properties for name in required)
        or type(additional) is not bool
        or not _bounded_integer(minimum)
        or not _bounded_integer(maximum)
        or not minimum <= len(value) <= maximum
        or not all(isinstance(name, str) and isinstance(rule, dict)
                   for name, rule in properties.items())
        or not all(name in value for name in required)
        or additional is False and not set(value) <= set(properties)
    ):
        return False
    return all(
        name not in properties or _schema_match(properties[name], item, depth + 1)
        for name, item in value.items()
    )


def _arguments_match(schema: dict, arguments: dict) -> bool:
    try:
        return _schema_supported(schema) and _schema_match(schema, arguments)
    except (TypeError, ValueError, UnicodeError, RecursionError):
        return False


def _tool_result(value) -> dict:
    if not isinstance(value, dict) or not set(value) <= {"content", "structuredContent", "isError"}:
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    if not _portable_result_value(value):
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    if "isError" in value and type(value["isError"]) is not bool:
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    if value.get("isError") is True:
        raise DraftError("MCP_TOOL_RESULT_ERROR")
    if ("content" in value and value["content"] is None) or (
        "structuredContent" in value and value["structuredContent"] is None
    ):
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    content = value.get("content")
    structured = value.get("structuredContent")
    if content is None and structured is None:
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    if content is not None:
        if not isinstance(content, list) or not 1 <= len(content) <= 128:
            raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
        for block in content:
            if (
                not isinstance(block, dict)
                or not set(block) <= {"type", "text", "annotations"}
                or block.get("type") != "text"
                or not isinstance(block.get("text"), str)
                or len(block["text"].encode()) > 32768
                or "annotations" in block and not isinstance(block["annotations"], dict)
            ):
                raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    if structured is not None and (
        not isinstance(structured, dict)
        or _encoded_size(structured, "MCP_TOOL_EFFECT_UNKNOWN") > 32768
    ):
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    if _encoded_size(value, "MCP_TOOL_EFFECT_UNKNOWN") > MAX_RESPONSE_BYTES:
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN")
    return value


def handle_tool_call(store, raw: bytes, route_server_id: str, confirmations) -> dict:
    if not authority():
        raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
    if len(raw) > MAX_TOOL_BODY_BYTES:
        raise DraftError("MCP_DECISION_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("MCP_TOOL_CALL_INVALID") from None
    if not isinstance(envelope, dict) or set(envelope) != TOKEN_ENVELOPE_KEYS:
        raise DraftError("MCP_TOOL_CALL_INVALID")
    if envelope["server_id"] != route_server_id:
        raise DraftError("MCP_SERVER_PATH_MISMATCH")
    decision = _tool_decision(envelope["decision"])
    if not isinstance(envelope["confirmation_token"], str):
        raise DraftError("OPERATOR_CONFIRMATION_INVALID")
    if decision["server_id"] != route_server_id:
        raise DraftError("MCP_DECISION_MISMATCH")
    confirmations.verify(
        envelope["confirmation_token"],
        kind="MCP_TOOL_CALL",
        binding=_tool_binding(route_server_id, decision),
    )
    origin, resolved, session, _info, names, advertised = _open_session(
        store, route_server_id, decision["endpoint"]
    )
    try:
        supported = all(_schema_supported(schema) for schema in advertised.values())
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise DraftError("MCP_PROTOCOL") from None
    if not supported:
        raise DraftError("MCP_PROTOCOL")
    if decision["tool_name"] not in names:
        raise DraftError("MCP_TOOL_NOT_FOUND")
    if not _arguments_match(advertised[decision["tool_name"]], decision["arguments"]):
        raise DraftError("MCP_TOOL_CALL_INVALID")
    confirmations.consume(
        envelope["confirmation_token"],
        kind="MCP_TOOL_CALL",
        binding=_tool_binding(route_server_id, decision),
    )
    try:
        called, _ = request(
            origin,
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": decision["tool_name"],
                    "arguments": decision["arguments"],
                },
            },
            3,
            session,
            resolved,
        )
        result = _tool_result(called.get("result"))
        return {
            "status": "CALLED",
            "endpoint": origin,
            "tool_name": decision["tool_name"],
            "result": result,
            "requests_made": 4,
            "source": "ACTUAL_SERVER_RESPONSE",
            "authority": "OPERATOR_CONFIRMED_TOOL_CALL",
            "device_control": "OPERATOR_CONFIRMED",
        }
    except Exception:
        raise DraftError("MCP_TOOL_EFFECT_UNKNOWN") from None
