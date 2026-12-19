"""One operator-authorized model request: actual model text, never authority.

Default is closed. The route answers AI_INFER_NOT_AVAILABLE until the operator sets the exact
`DDOSPECTOR_AI_OUTBOUND=1` authority for this process. The named credential reference is resolved
for the single request that needs it and is never stored, logged or reflected. A model answer is
reported as what the model actually returned; it changes no policy, budget, measurement or verdict,
and `POST /api/v1/agent/execute` remains denied.
"""

import hashlib
import json
import os
import re
import time
from collections import deque
from threading import Lock
from weakref import WeakKeyDictionary

import httpx2

from .ai_probe import request_authority, resolve_credential
from .ai_settings import credential_transport_safe, transport_canonical_base_url
from .encoding import strict_json
from .errors import DraftError
from .models import InferenceInput
from .outbound_deadline import outbound_deadline
from .outbound_target import resolved_target

REQUEST_BYTES = 64 * 1024
RESPONSE_BYTES = 65536
MAX_PROMPT_CHARS = 4096
CONNECT_SECONDS = 3
WRITE_SECONDS = 5
READ_SECONDS = 10
OVERALL_SECONDS = 12
IMPLEMENTED_FORMATS = {"openai"}

CREDENTIAL_BINDINGS_ENV = "DDOSPECTOR_AI_CREDENTIAL_BINDINGS"
_LIMIT_LOCK = Lock()
_LIMITERS = WeakKeyDictionary()


def _acquire_limit(store, profile: dict) -> dict:
    second_limit = profile["rate_per_second"]
    minute_limit = profile["rate_per_minute"]
    if second_limit <= 0 or minute_limit <= 0:
        raise DraftError("AI_INFER_RATE_LIMIT_REQUIRED")
    now = time.monotonic()
    with _LIMIT_LOCK:
        profiles = _LIMITERS.setdefault(store, {})
        state = profiles.setdefault(profile["id"], {
            "second": deque(), "minute": deque(), "active": False,
        })
        while state["second"] and now - state["second"][0] >= 1:
            state["second"].popleft()
        while state["minute"] and now - state["minute"][0] >= 60:
            state["minute"].popleft()
        if state["active"] or len(state["second"]) >= second_limit \
                or len(state["minute"]) >= minute_limit:
            raise DraftError("AI_INFER_RATE_LIMITED")
        state["active"] = True
        state["second"].append(now)
        state["minute"].append(now)
        return state


def _release_limit(state: dict) -> None:
    with _LIMIT_LOCK:
        state["active"] = False


def credential_binding_sha256(profile: dict) -> str:
    """Bind the stored profile identity to its exact credential destination and reference."""
    value = {
        "profile_id": profile["id"],
        "base_url": profile["base_url"],
        "credential_env": profile["credential_env"],
    }
    raw = json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _credential_binding_admitted(profile: dict) -> bool:
    raw = os.environ.get(CREDENTIAL_BINDINGS_ENV, "")
    values = raw.split(",") if raw else []
    if any(re.fullmatch(r"[0-9a-f]{64}", value) is None for value in values):
        return False
    return credential_binding_sha256(profile) in values


def pinned_origin(base_url: str) -> str:
    """Return the exact transport-canonical endpoint without DNS or secret access."""
    return transport_canonical_base_url(base_url)


def handle(store, raw: bytes) -> dict:
    """The authority check precedes any storage read, so a closed path touches nothing."""
    if not request_authority().outbound_enabled:
        raise DraftError("AI_INFER_NOT_AVAILABLE")
    if len(raw) > REQUEST_BYTES:
        raise DraftError("AI_INFER_REQUEST_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("AI_INFER_INVALID") from None
    try:
        value = InferenceInput.model_validate(envelope)
    except Exception:
        raise DraftError("AI_INFER_INVALID") from None
    return generate(
        store,
        value.profile_id,
        value.prompt,
        value.settings_revision,
    )


def generate(store, profile_id: str, prompt: str, settings_revision: int | None = None) -> dict:
    if not request_authority().outbound_enabled:
        raise DraftError("AI_INFER_NOT_AVAILABLE")
    if not isinstance(prompt, str) or not 1 <= len(prompt) <= MAX_PROMPT_CHARS:
        raise DraftError("AI_INFER_INVALID")
    try:
        prompt.encode("utf-8")
    except UnicodeError:
        raise DraftError("AI_INFER_INVALID") from None
    if settings_revision is None:
        snapshot = store.ai_snapshot()
        settings_revision = snapshot.get("revision", 0)
    try:
        profile = store.bound_ai_profile(profile_id, settings_revision)
    except DraftError as failure:
        if failure.code == "AI_PROFILE_NOT_FOUND":
            raise DraftError("AI_INFER_PROFILE_NOT_FOUND") from None
        raise
    if profile["format"] not in IMPLEMENTED_FORMATS:
        raise DraftError("AI_INFER_FORMAT_NOT_IMPLEMENTED")
    try:
        transport_canonical_base_url(profile["base_url"])
    except ValueError:
        raise DraftError("AI_PROFILE_ENDPOINT_INVALID") from None
    if not _credential_binding_admitted(profile):
        raise DraftError("AI_INFER_PROFILE_NOT_AUTHORIZED")
    origin = pinned_origin(profile["base_url"])
    headers = {
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Content-Type": "application/json",
    }
    credential = resolve_credential(profile)
    if credential is not None:
        if not credential_transport_safe(profile["base_url"]):
            raise DraftError("AI_CREDENTIAL_TRANSPORT_UNSAFE")
        if (
            len(credential) > 8192
            or not credential.isascii()
            or any(ord(char) < 33 or ord(char) > 126 for char in credential)
        ):
            raise DraftError("AI_CREDENTIAL_UNAVAILABLE")
        headers["Authorization"] = f"Bearer {credential}"
    body = {
        "model": profile["model"],
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
    }
    if profile["max_tokens"]:
        body[profile["max_tokens_field"] or "max_tokens"] = min(profile["max_tokens"], 1024)
    started = time.monotonic()
    target = origin + ("chat/completions" if origin.endswith("/") else "/chat/completions")
    resolved, host, extensions = resolved_target(
        target, "AI_INFER_TIMEOUT", "AI_INFER_UNAVAILABLE"
    )
    limit = _acquire_limit(store, profile)
    try:
        response = send(resolved, body, {**headers, **host}, extensions)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        if not 200 <= response.status_code < 300:
            raise DraftError("AI_INFER_EFFECT_UNKNOWN")
        if len(response.content) > RESPONSE_BYTES:
            raise DraftError("AI_INFER_EFFECT_UNKNOWN")
        if response.headers.get("content-type", "").split(";")[0] != "application/json":
            raise DraftError("AI_INFER_EFFECT_UNKNOWN")
        data = strict_json(response.content)
        text, finish_reason = completion(data)
        result = {
            "status": "GENERATED",
            "profile": profile["id"],
            "model": profile["model"],
            "endpoint": origin,
            "status_code": response.status_code,
            "elapsed_ms": elapsed_ms,
            "credential": "reference_resolved" if credential is not None else "none",
            "text": text,
            "finish_reason": finish_reason,
            "source": "ACTUAL_MODEL_RESPONSE",
            "authority": "NONE",
            "authority_note": "Model output is not an approval, a measurement or a verdict.",
        }
        json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8")
        return result
    except Exception:
        raise DraftError("AI_INFER_EFFECT_UNKNOWN") from None
    finally:
        try:
            _release_limit(limit)
        except Exception:
            raise DraftError("AI_INFER_EFFECT_UNKNOWN") from None


def send(target: str, body: dict, headers: dict, extensions: dict | None = None) -> httpx2.Response:
    """One owned request, capped during transfer: no environment trust, proxy, redirect, retry."""
    limits = httpx2.Limits(max_connections=1, max_keepalive_connections=0)
    transport = httpx2.HTTPTransport(trust_env=False, retries=0, limits=limits)
    timeout = httpx2.Timeout(
        connect=CONNECT_SECONDS, write=WRITE_SECONDS, read=READ_SECONDS, pool=CONNECT_SECONDS
    )
    with httpx2.Client(
        transport=transport, trust_env=False, timeout=timeout, follow_redirects=False
    ) as client, outbound_deadline(client, OVERALL_SECONDS), client.stream(
        "POST", target, headers=headers, json=body, extensions=extensions or {}
    ) as response:
        chunks = []
        total = 0
        for chunk in response.iter_bytes():
            total += len(chunk)
            if total > RESPONSE_BYTES:
                raise DraftError("AI_INFER_TOO_LARGE")
            chunks.append(chunk)
        return httpx2.Response(
            response.status_code, headers=response.headers, content=b"".join(chunks)
        )


def completion(data: object) -> tuple[str, str]:
    try:
        if not isinstance(data, dict):
            raise ValueError
        choices = data["choices"]
        if not isinstance(choices, list) or len(choices) != 1:
            raise ValueError
        choice = choices[0]
        if type(choice.get("index")) is not int or choice["index"] != 0:
            raise ValueError
        message = choice["message"]
        if message.get("role") != "assistant" or "tool_calls" in message:
            raise ValueError
        text = message["content"]
        if not isinstance(text, str) or not text:
            raise DraftError("AI_INFER_EMPTY")
        if len(text) > RESPONSE_BYTES:
            raise DraftError("AI_INFER_TOO_LARGE")
        text.encode("utf-8")
        finish_reason = choice.get("finish_reason")
        if finish_reason is not None and (
            not isinstance(finish_reason, str) or len(finish_reason) > 64
        ):
            raise ValueError
        if finish_reason is not None:
            finish_reason.encode("utf-8")
        return text, finish_reason
    except DraftError:
        raise
    except (
        ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError, UnicodeError
    ):
        raise DraftError("AI_INFER_PROTOCOL") from None
