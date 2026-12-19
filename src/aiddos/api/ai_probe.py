"""Explicitly admitted outbound AI probe: one owned request, no inference, no reflection.

Default is closed. The routes stay denied until the operator sets the exact
`DDOSPECTOR_AI_OUTBOUND=1` authority, and the stored credential reference is resolved
only for the single request that needs it. Nothing is executed, inferred, stored,
logged or reflected from the credential value.
"""

import logging
import os
import time
from dataclasses import dataclass
from typing import cast

import httpx2

from .ai_settings import credential_transport_safe, transport_canonical_base_url
from .encoding import strict_json
from .errors import DraftError
from .models import ProbeInput
from .outbound_deadline import outbound_deadline
from .outbound_target import resolved_target

MAX_CREDENTIAL_CHARS = 256
MAX_MODEL_ENTRIES = 200
PROBE_BYTES = 64 * 1024
CONNECT_SECONDS = 3
WRITE_SECONDS = 5
READ_SECONDS = 10
OVERALL_SECONDS = 12
_warned = False


@dataclass(frozen=True)
class ProbeAuthority:
    outbound_enabled: bool = False


def authority() -> ProbeAuthority:
    """Closed unless the exact single flag is present for this process."""
    global _warned
    flag = os.environ.get("DDOSPECTOR_AI_OUTBOUND")
    if flag in (None, "", "0"):
        return ProbeAuthority()
    if flag != "1":
        raise ValueError("DDOSPECTOR_AI_OUTBOUND must be 0 or 1")
    if not _warned:
        _warned = True
        logging.getLogger(__name__).warning(
            "OUTBOUND AI AUTHORITY enabled: one bounded, no-retry, no-proxy probe or inference "
            "request may be made to the stored literal origin, carrying the named credential "
            "reference. No approval, storage write or credential reflection is added."
        )
    return ProbeAuthority(True)


def request_authority() -> ProbeAuthority:
    """Request-path read: an invalid value is never admitted, the path stays closed."""
    try:
        return authority()
    except ValueError:
        return ProbeAuthority()


def resolve_credential(profile: dict, environ: dict | None = None) -> str | None:
    """Resolve the named reference for one request only; never store, log or reflect it."""
    name = profile.get("credential_env") or ""
    if not name:
        return None
    value = (os.environ if environ is None else environ).get(name)
    if not value or len(value) > MAX_CREDENTIAL_CHARS or any(c.isspace() for c in value):
        raise DraftError("AI_CREDENTIAL_UNAVAILABLE")
    return value


def send(target: str, headers: dict, extensions: dict | None = None) -> httpx2.Response:
    """One owned request, capped during transfer: no environment trust, proxy, redirect, retry."""
    limits = httpx2.Limits(max_connections=1, max_keepalive_connections=0)
    transport = httpx2.HTTPTransport(trust_env=False, retries=0, limits=limits)
    timeout = httpx2.Timeout(
        connect=CONNECT_SECONDS, write=WRITE_SECONDS, read=READ_SECONDS, pool=CONNECT_SECONDS
    )
    with httpx2.Client(
        transport=transport, trust_env=False, timeout=timeout, follow_redirects=False
    ) as client, outbound_deadline(client, OVERALL_SECONDS), client.stream(
        "GET", target, headers=headers, extensions=extensions or {}
    ) as response:
        chunks = []
        total = 0
        for chunk in response.iter_bytes():
            total += len(chunk)
            if total > PROBE_BYTES:
                raise DraftError("AI_PROBE_TOO_LARGE")
            chunks.append(chunk)
        return httpx2.Response(
            response.status_code, headers=response.headers, content=b"".join(chunks)
        )


def pinned_origin(base_url: str) -> tuple[str, str]:
    """Return the stored literal origin and its single bounded models target."""
    origin = transport_canonical_base_url(base_url)
    return origin, origin + ("models" if origin.endswith("/") else "/models")


def model_entries(data: object) -> list[dict]:
    if type(data) is not dict or set(data) != {"data"} or type(data["data"]) is not list:
        raise DraftError("AI_PROBE_PROTOCOL")
    entries = data["data"]
    if len(entries) > MAX_MODEL_ENTRIES:
        raise DraftError("AI_PROBE_PROTOCOL")
    result = []
    for entry in entries:
        if (
            type(entry) is not dict
            or set(entry) != {"id"}
            or type(entry["id"]) is not str
            or not 1 <= len(entry["id"]) <= 200
        ):
            raise DraftError("AI_PROBE_PROTOCOL")
        model_id = cast(str, entry.get("id"))
        try:
            model_id.encode("utf-8", errors="strict")
        except UnicodeError:
            raise DraftError("AI_PROBE_PROTOCOL") from None
        result.append({"id": model_id})
    return result


def handle(store, body: bytes, mode: str) -> dict:
    """Denial precedes body grammar; the stored reference is resolved only after admission."""
    if not request_authority().outbound_enabled:
        raise DraftError("AI_CONNECTION_NOT_AVAILABLE")
    try:
        data = strict_json(body)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("VALIDATION_ERROR") from None
    try:
        value = ProbeInput.model_validate(data)
    except Exception:
        raise DraftError("VALIDATION_ERROR") from None
    return probe(store, value.profile_id, mode, value.settings_revision)


def probe(store, profile_id: str, mode: str, settings_revision: int | None = None) -> dict:
    if settings_revision is None:
        snapshot = store.ai_snapshot()
        settings_revision = snapshot.get("revision", 0)
    profile = store.bound_ai_profile(profile_id, settings_revision)
    try:
        origin, target = pinned_origin(profile["base_url"])
    except ValueError:
        raise DraftError("AI_PROFILE_ENDPOINT_INVALID") from None
    headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
    credential = resolve_credential(profile)
    if credential is not None:
        if not credential_transport_safe(profile["base_url"]):
            raise DraftError("AI_CREDENTIAL_TRANSPORT_UNSAFE")
        headers["Authorization"] = f"Bearer {credential}"
    resolved, host, extensions = resolved_target(
        target, "AI_PROBE_TIMEOUT", "AI_PROBE_UNAVAILABLE"
    )
    started = time.monotonic()
    try:
        response = send(resolved, {**headers, **host}, extensions)
    except httpx2.TimeoutException:
        raise DraftError("AI_PROBE_TIMEOUT") from None
    except httpx2.HTTPError:
        raise DraftError("AI_PROBE_UNAVAILABLE") from None
    latency_ms = int((time.monotonic() - started) * 1000)
    if not 200 <= response.status_code < 300:
        raise DraftError("AI_PROBE_UNAVAILABLE")
    if len(response.content) > PROBE_BYTES:
        raise DraftError("AI_PROBE_TOO_LARGE")
    if response.headers.get("content-type", "").split(";")[0] != "application/json":
        raise DraftError("AI_PROBE_PROTOCOL")
    try:
        data = strict_json(response.content)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("AI_PROBE_PROTOCOL") from None
    entries = model_entries(data)
    result = {
        "probe": mode,
        "endpoint": origin,
        "status": response.status_code,
        "credential": "reference_resolved" if credential is not None else "none",
    }
    if mode == "connection":
        result["latency_ms"] = latency_ms
    else:
        result["models"] = entries
    return result
