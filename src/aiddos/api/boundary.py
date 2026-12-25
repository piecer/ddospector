"""Pre-framework bounded admission; loopback by default, explicit LAN opt-in.

Origin/Host checks are browser request hardening, NOT production authentication.
Non-browser requests without Origin are allowed when Host is loopback.
"""

import asyncio
import re
import threading
import time

from starlette.responses import Response

from . import runtime
from .ai_inference import REQUEST_BYTES as AI_INFERENCE_BODY_BYTES
from .ai_probe import request_authority as probe_authority
from .dev_access import DevelopmentAccess
from .encoding import strict_json
from .errors import DraftError, error_response
from .live_api import MAX_REQUEST_BYTES as LIVE_BODY_BYTES
from .mcp_broker import MAX_CONNECT_BODY_BYTES as MCP_DECISION_BODY_BYTES
from .mcp_broker import MAX_TOOL_BODY_BYTES as MCP_TOOL_REQUEST_BYTES

LOCAL_ACCESS = DevelopmentAccess()
MAX_BODY_BYTES = 256 * 1024
MAX_BODY_FRAMES = 4096
BODY_TIMEOUT_SECONDS = 5.0
OPERATOR_CONFIRMATION_BODY_BYTES = 1024

# Shared by all app instances; no queued body readers or per-loop locks.
_EVIDENCE_UPLOAD = threading.BoundedSemaphore(1)
ALLOWED_ORIGINS = frozenset(
    f"http://{host}:{port}"
    for host in ("localhost", "127.0.0.1", "[::1]")
    for port in (5173, 5175, 5180, 5182)
)
SECURITY_HEADERS = frozenset(
    {
        "host",
        "origin",
        "content-type",
        "content-length",
        "content-encoding",
        "transfer-encoding",
        "sec-fetch-site",
        "access-control-request-method",
        "access-control-request-headers",
        "x-ddospector-confirmed-by",
    }
)
DENIAL_PATHS = frozenset(
    {
        "/api/v1/live/preflight",
        "/api/v1/live/validate",
        "/api/v1/runs",
        "/api/v1/agent/execute",
        "/api/v1/ai-settings/test",
        "/api/v1/ai-settings/models",
    }
)
AI_PROBE_PATHS = frozenset(
    {"/api/v1/ai-settings/test", "/api/v1/ai-settings/models"}
)
LIVE_PATHS = frozenset({"/api/v1/live/preflight", "/api/v1/live/validate", "/api/v1/runs"})
LIVE_DISCARD_PATH = re.compile(r"/api/v1/live/preflight/[^/]+")
AI_INFERENCE_PATH = "/api/v1/ai/inference"
OPERATOR_CONFIRMATION_PATH = re.compile(r"/api/v1/operator-confirmations/[^/]+")
MCP_DECISION_PATH = re.compile(r"/api/v1/mcp/servers/[^/]+/(?:connect|validate)")
MCP_TOOL_PATH = re.compile(r"/api/v1/mcp/servers/[^/]+/tools/(?:validate|call)")
MCP_OUTBOUND_PATH = re.compile(
    r"/api/v1/mcp/servers/[^/]+/(?:connect|validate|tools/(?:validate|call))"
)


def denial_paths() -> frozenset[str]:
    """Closed authorities deny before body grammar, storage, DNS or sockets."""
    denied = DENIAL_PATHS
    if probe_authority().outbound_enabled:
        denied -= AI_PROBE_PATHS
    if runtime.admitted("DDOSPECTOR_LIVE_OUTBOUND"):
        denied -= LIVE_PATHS
    return denied


def denial_code(path: str) -> str | None:
    if path == "/api/v1/agent/execute":
        return "AGENT_EXECUTION_NOT_AVAILABLE"
    if path in AI_PROBE_PATHS and not probe_authority().outbound_enabled:
        return "AI_CONNECTION_NOT_AVAILABLE"
    if (path in LIVE_PATHS or LIVE_DISCARD_PATH.fullmatch(path)) and not runtime.admitted(
        "DDOSPECTOR_LIVE_OUTBOUND"
    ):
        return "LIVE_NOT_AVAILABLE"
    if path == AI_INFERENCE_PATH and not runtime.admitted("DDOSPECTOR_AI_OUTBOUND"):
        return "AI_INFER_NOT_AVAILABLE"
    if MCP_OUTBOUND_PATH.fullmatch(path) and not runtime.admitted("DDOSPECTOR_MCP_OUTBOUND"):
        return "MCP_CONNECTION_NOT_AVAILABLE"
    return None


def denial_precedes_grammar(path: str) -> bool:
    return denial_code(path) is not None


def checked_headers(scope: dict, access: DevelopmentAccess = LOCAL_ACCESS) -> dict[str, str]:
    headers = {}
    for name, value in scope["headers"]:
        key = name.decode("latin-1").lower()
        if key in SECURITY_HEADERS and key in headers:
            raise DraftError("INVALID_FRAMING")
        headers[key] = value.decode("latin-1")
    host = headers.get("host", "")
    if host != access.authority and not re.fullmatch(
        r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?", host
    ):
        raise DraftError("HOST_NOT_ALLOWED")
    origin = headers.get("origin")
    if (origin is not None and origin not in ALLOWED_ORIGINS and origin != access.origin) or (
        origin is None and headers.get("sec-fetch-site") == "cross-site"
    ):
        raise DraftError("ORIGIN_NOT_ALLOWED")
    return headers


def body_headers(
    headers: dict[str, str], limit=MAX_BODY_BYTES, excess="BODY_TOO_LARGE"
) -> int | None:
    if not re.fullmatch(
        r'application/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?',
        headers.get("content-type", ""),
        re.IGNORECASE,
    ):
        raise DraftError("JSON_REQUIRED")
    if "content-encoding" in headers:
        raise DraftError("UNSUPPORTED_ENCODING")
    length = headers.get("content-length")
    transfer = headers.get("transfer-encoding")
    if transfer is not None and (transfer != "chunked" or length is not None):
        raise DraftError("INVALID_FRAMING")
    if length is None:
        return None
    if not re.fullmatch(r"[0-9]{1,20}", length):
        raise DraftError("INVALID_FRAMING")
    size = int(length)
    if size > limit:
        raise DraftError(excess)
    return size


class DevelopmentBoundary:
    def __init__(self, app, access: DevelopmentAccess = LOCAL_ACCESS):
        self.app = app
        self.access = access

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        origin = None
        evidence_permit = False

        async def protected_send(message):
            if message["type"] == "http.response.start":
                message["headers"] = [*message.get("headers", []), (b"cache-control", b"no-store")]
                if origin is not None:
                    message["headers"].extend(
                        [
                            (b"access-control-allow-origin", origin.encode("ascii")),
                            (b"vary", b"Origin"),
                        ]
                    )
            await send(message)

        try:
            headers = checked_headers(scope, self.access)
            origin = headers.get("origin")
            if scope["method"] == "OPTIONS":
                requested_method = headers.get("access-control-request-method")
                allowed_methods = {"GET", "POST", "PUT"}
                if LIVE_DISCARD_PATH.fullmatch(scope["path"]):
                    allowed_methods.add("DELETE")
                requested_headers = {
                    value.strip().lower()
                    for value in headers.get("access-control-request-headers", "").split(",")
                    if value.strip()
                }
                if (
                    origin is None
                    or requested_method not in allowed_methods
                    or not requested_headers <= {"content-type", "x-ddospector-confirmed-by"}
                ):
                    raise DraftError("ORIGIN_NOT_ALLOWED")
                await Response(
                    status_code=204,
                    headers={
                        "Access-Control-Allow-Methods": ", ".join(sorted(allowed_methods)),
                        "Access-Control-Allow-Headers": "Content-Type, X-DDoSpector-Confirmed-By",
                    },
                )(scope, receive, protected_send)
                return
            if scope["method"] not in {"GET", "HEAD"}:
                code = denial_code(scope["path"])
                if code is not None:
                    raise DraftError(code)
            downstream_receive = receive
            offline = scope["path"] == "/api/v1/offline-runs" or scope["path"].startswith(
                "/api/v1/offline-runs/"
            )
            evidence = scope["path"] == "/api/v1/evidence" or scope["path"].startswith(
                "/api/v1/evidence/"
            )
            projects = scope["path"] == "/api/v1/trial-projects" or scope["path"].startswith(
                "/api/v1/trial-projects/"
            )
            if evidence and scope["method"] not in {"GET", "HEAD", "POST"}:
                raise DraftError("METHOD_NOT_ALLOWED")
            limit = 1024 if offline else MAX_BODY_BYTES
            excess = "RUN_BODY_TOO_LARGE" if offline else "BODY_TOO_LARGE"
            if scope["path"] in LIVE_PATHS or LIVE_DISCARD_PATH.fullmatch(scope["path"]):
                limit, excess = LIVE_BODY_BYTES, "LIVE_REQUEST_TOO_LARGE"
            if OPERATOR_CONFIRMATION_PATH.fullmatch(scope["path"]):
                limit, excess = OPERATOR_CONFIRMATION_BODY_BYTES, "OPERATOR_CONFIRMATION_INVALID"
            if MCP_DECISION_PATH.fullmatch(scope["path"]):
                limit, excess = MCP_DECISION_BODY_BYTES, "MCP_DECISION_TOO_LARGE"
            if MCP_TOOL_PATH.fullmatch(scope["path"]):
                limit, excess = MCP_TOOL_REQUEST_BYTES, "MCP_DECISION_TOO_LARGE"
            if scope["path"] == AI_INFERENCE_PATH:
                limit, excess = AI_INFERENCE_BODY_BYTES, "AI_INFER_REQUEST_TOO_LARGE"
            chat = scope["path"].startswith("/api/v1/chat/")
            if chat:
                limit, excess = 32768, "CHAT_BODY_TOO_LARGE"
            if (
                (offline or evidence or projects or chat)
                and scope["method"] in {"GET", "HEAD"}
                and ("transfer-encoding" in headers or headers.get("content-length", "0") != "0")
            ):
                raise DraftError("INVALID_FRAMING")
            if scope["method"] not in {"GET", "HEAD"}:
                expected_length = body_headers(headers, limit, excess)
                if evidence and scope["method"] == "POST":
                    evidence_permit = _EVIDENCE_UPLOAD.acquire(blocking=False)
                    if not evidence_permit:
                        raise DraftError("EVIDENCE_BUSY")
                body = bytearray()
                try:
                    async with asyncio.timeout(BODY_TIMEOUT_SECONDS):
                        for _ in range(MAX_BODY_FRAMES):
                            message = await receive()
                            if message["type"] == "http.disconnect":
                                return
                            chunk = message.get("body", b"")
                            if len(body) + len(chunk) > limit:
                                raise DraftError(excess)
                            body.extend(chunk)
                            if not message.get("more_body", False):
                                break
                        else:
                            raise DraftError(excess)
                except TimeoutError:
                    raise DraftError("REQUEST_TIMEOUT") from None
                if expected_length is not None and len(body) != expected_length:
                    raise DraftError("INVALID_FRAMING")
                raw = bytes(body)
                if not denial_precedes_grammar(scope["path"]):
                    try:
                        strict_json(raw)
                    except (ValueError, RecursionError):
                        raise DraftError("VALIDATION_ERROR") from None
                sent = False

                async def replay():
                    nonlocal sent
                    if not sent:
                        sent = True
                        return {"type": "http.request", "body": raw, "more_body": False}
                    return await receive()

                downstream_receive = replay
            if offline or evidence or projects:
                scope["s02_deadline"] = time.monotonic() + 5.0
            await self.app(scope, downstream_receive, protected_send)
        except DraftError as exc:
            await error_response(exc.code)(scope, receive, protected_send)
        finally:
            if evidence_permit:
                _EVIDENCE_UPLOAD.release()
