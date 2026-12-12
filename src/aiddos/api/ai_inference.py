"""One operator-authorized model request: actual model text, never authority.

Default is closed. The route answers AI_INFER_NOT_AVAILABLE until the operator sets the exact
`DDOSPECTOR_AI_OUTBOUND=1` authority for this process. The named credential reference is resolved
for the single request that needs it and is never stored, logged or reflected. A model answer is
reported as what the model actually returned; it changes no policy, budget, measurement or verdict,
and `POST /api/v1/agent/execute` remains denied.
"""

import time

import httpx2

from .ai_probe import authority, pinned_origin, resolve_credential
from .encoding import strict_json
from .errors import DraftError

REQUEST_BYTES = 8192
RESPONSE_BYTES = 65536
MAX_PROMPT_CHARS = 4096
CONNECT_SECONDS = 3
WRITE_SECONDS = 5
READ_SECONDS = 10
IMPLEMENTED_FORMATS = {"openai"}
ENVELOPE_KEYS = {"profile_id", "prompt"}


def handle(store, raw: bytes) -> dict:
    """The authority check precedes any storage read, so a closed path touches nothing."""
    if not authority().outbound_enabled:
        raise DraftError("AI_INFER_NOT_AVAILABLE")
    if len(raw) > REQUEST_BYTES:
        raise DraftError("AI_INFER_TOO_LARGE")
    try:
        envelope = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("AI_INFER_INVALID") from None
    if not isinstance(envelope, dict) or set(envelope) != ENVELOPE_KEYS:
        raise DraftError("AI_INFER_INVALID")
    return generate(store, envelope["profile_id"], envelope["prompt"])


def generate(store, profile_id: str, prompt: str) -> dict:
    if not authority().outbound_enabled:
        raise DraftError("AI_INFER_NOT_AVAILABLE")
    if not isinstance(prompt, str) or not 1 <= len(prompt) <= MAX_PROMPT_CHARS:
        raise DraftError("AI_INFER_INVALID")
    profile = next(
        (entry for entry in store.ai_snapshot()["profiles"] if entry["id"] == profile_id),
        None,
    )
    if profile is None:
        raise DraftError("AI_INFER_PROFILE_NOT_FOUND")
    if profile["format"] not in IMPLEMENTED_FORMATS:
        raise DraftError("AI_INFER_FORMAT_NOT_IMPLEMENTED")
    origin, _ = pinned_origin(profile["base_url"])
    headers = {
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Content-Type": "application/json",
    }
    credential = resolve_credential(profile)
    if credential is not None:
        headers["Authorization"] = f"Bearer {credential}"
    body = {
        "model": profile["model"],
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
    }
    if profile["max_tokens"]:
        body[profile["max_tokens_field"] or "max_tokens"] = min(profile["max_tokens"], 1024)
    started = time.monotonic()
    response = send(origin, body, headers)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    if not 200 <= response.status_code < 300:
        raise DraftError("AI_INFER_UNAVAILABLE")
    if len(response.content) > RESPONSE_BYTES:
        raise DraftError("AI_INFER_TOO_LARGE")
    if response.headers.get("content-type", "").split(";")[0] != "application/json":
        raise DraftError("AI_INFER_PROTOCOL")
    try:
        data = strict_json(response.content)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("AI_INFER_PROTOCOL") from None
    text, finish_reason = completion(data)
    return {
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


def send(origin: str, body: dict, headers: dict) -> httpx2.Response:
    """One owned request, capped during transfer: no environment trust, proxy, redirect, retry."""
    limits = httpx2.Limits(max_connections=1, max_keepalive_connections=0)
    transport = httpx2.HTTPTransport(trust_env=False, retries=0, limits=limits)
    timeout = httpx2.Timeout(
        connect=CONNECT_SECONDS, write=WRITE_SECONDS, read=READ_SECONDS, pool=CONNECT_SECONDS
    )
    with httpx2.Client(
        transport=transport, trust_env=False, timeout=timeout, follow_redirects=False
    ) as client, client.stream("POST", f"{origin}/chat/completions", json=body,
                               headers=headers) as response:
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
        return text, choice.get("finish_reason")
    except DraftError:
        raise
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError):
        raise DraftError("AI_INFER_PROTOCOL") from None
