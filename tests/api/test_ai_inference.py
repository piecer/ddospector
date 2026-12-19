"""Model inference is closed without the operator outbound authority. When admitted, one bounded
request is made and the answer reported is the actual server response. The provider here is a test
fixture; no real model is contacted and the credential value is never reflected."""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx2
import pytest

from aiddos.api import ai_inference
from aiddos.api.errors import DraftError

CREDENTIAL = "test-only-reference-value"
SEEN = []


class FixtureProvider(BaseHTTPRequestHandler):
    reply: dict = {}

    def log_message(self, format, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        SEEN.append(dict(json.loads(self.rfile.read(length))))
        payload = json.dumps(self.reply).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


@pytest.fixture
def provider():
    FixtureProvider.reply = {
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "actual model text"},
                     "finish_reason": "stop"}]
    }
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureProvider)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}/v1"
    server.shutdown()
    thread.join(timeout=5)
    server.server_close()


def profile_for(base_url, **updates):
    value = {
        "id": "fixtureprofile",
        "name": "Fixture",
        "format": "openai",
        "model": "fixture-model",
        "base_url": base_url,
        "credential_env": "TEST_INFER_CRED",
        "rate_per_second": 100,
        "rate_per_minute": 100,
        "context_window_k": 32,
        "streaming": False,
        "max_tokens": 1024,
        "max_tokens_field": "",
        "thinking_type": "",
        "reasoning_effort": "",
        "retry": {
            "connect": {"attempts": 0, "interval_ms": 0},
            "empty": {"attempts": 0, "interval_ms": 0},
            "stream": {"attempts": 0, "interval_ms": 0},
        },
    }
    value.update(updates)
    return value


def infer(client, profile_id="fixtureprofile", prompt="count the records", settings_revision=1):
    return client.post("/api/v1/ai/inference", json={
        "profile_id": profile_id,
        "prompt": prompt,
        "settings_revision": settings_revision,
    })


def authorize(monkeypatch, profile, *, credential=CREDENTIAL):
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setenv(
        ai_inference.CREDENTIAL_BINDINGS_ENV,
        ai_inference.credential_binding_sha256(profile),
    )
    if credential is None:
        monkeypatch.delenv(profile["credential_env"], raising=False)
    else:
        monkeypatch.setenv(profile["credential_env"], credential)


def test_closed_authority_denies_before_storage_or_network(client, state_path, provider):
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile_for(provider)],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    raw = state_path.read_bytes()
    SEEN.clear()
    response = infer(client)
    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_NOT_AVAILABLE"
    # The conftest guard fails on any socket connect, so an empty SEEN plus unchanged storage
    # shows the closed path touched nothing.
    assert state_path.read_bytes() == raw
    assert SEEN == []


def test_invalid_authority_flag_is_closed_before_body_grammar(client, state_path, monkeypatch):
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "yes")
    raw = state_path.read_bytes() if state_path.exists() else None
    response = client.post(
        "/api/v1/ai/inference",
        content=b"not-json",
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_NOT_AVAILABLE"
    assert (state_path.read_bytes() if state_path.exists() else None) == raw


@pytest.mark.parametrize("revision", [True, False, 1.0, 1.5, -1, 9007199254740992])
def test_inference_revision_is_a_strict_bounded_integer_before_any_effect(
        client, monkeypatch, revision):
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setattr(ai_inference, "generate", lambda *_: pytest.fail("no profile or effect"))
    response = client.post("/api/v1/ai/inference", json={
        "profile_id": "fixtureprofile",
        "prompt": "hello",
        "settings_revision": revision,
    })
    assert response.status_code == 422
    assert response.json()["code"] == "AI_INFER_INVALID"


def test_admitted_inference_reports_the_actual_provider_answer(client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()  # this test intentionally reaches the loopback fixture provider
    authorize(monkeypatch, profile)
    SEEN.clear()
    response = infer(client)
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "GENERATED"
    assert data["source"] == "ACTUAL_MODEL_RESPONSE"
    assert data["text"] == "actual model text"
    assert data["finish_reason"] == "stop"
    assert data["authority"] == "NONE"
    assert data["credential"] == "reference_resolved"
    assert CREDENTIAL not in json.dumps(data)
    assert SEEN[0]["model"] == "fixture-model"
    assert SEEN[0]["messages"][0]["content"] == "count the records"


def test_full_prompt_character_contract_fits_the_request_envelope(
        client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    prompt = "한" * ai_inference.MAX_PROMPT_CHARS
    SEEN.clear()
    response = infer(client, prompt=prompt)
    assert response.status_code == 200
    assert SEEN[0]["messages"][0]["content"] == prompt


def test_oversized_inference_transport_has_a_distinct_request_error(client, monkeypatch):
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    body = json.dumps({
        "profile_id": "fixtureprofile",
        "prompt": "x" * ai_inference.REQUEST_BYTES,
    }).encode()
    assert ai_inference.REQUEST_BYTES < len(body) < 256 * 1024
    response = client.post(
        "/api/v1/ai/inference",
        content=body,
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 413
    assert response.json()["code"] == "AI_INFER_REQUEST_TOO_LARGE"


def test_protocol_and_empty_answers_are_refusals_not_substituted_text(
        client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    FixtureProvider.reply = {"choices": [{"index": 0,
                                          "message": {"role": "assistant", "content": ""},
                                          "finish_reason": "stop"}]}
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"

    FixtureProvider.reply = {"not_a_completion": True}
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"

    FixtureProvider.reply = {"choices": [{"index": 0,
                                          "message": {"role": "assistant", "content": "text"},
                                          "finish_reason": 7}]}
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"

    for field in ("content", "finish_reason"):
        FixtureProvider.reply = {"choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": "text" if field == "finish_reason" else "\ud800",
            },
            "finish_reason": "\ud800" if field == "finish_reason" else "stop",
        }]}
        response = infer(client)
        assert response.status_code == 503
        assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"


def test_named_reference_that_cannot_be_resolved_makes_no_request(client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile, credential=None)
    SEEN.clear()
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_CREDENTIAL_UNAVAILABLE"
    assert SEEN == []

    # An empty reference is not a credential either: it refuses instead of sending a blank header.
    monkeypatch.setenv("TEST_INFER_CRED", "")
    SEEN.clear()
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_CREDENTIAL_UNAVAILABLE"
    assert SEEN == []


def test_server_enforces_the_stored_per_profile_rate_limit(client, provider, monkeypatch):
    limited = profile_for(provider, rate_per_second=1, rate_per_minute=60)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [limited],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, limited)
    SEEN.clear()
    assert infer(client).status_code == 200
    response = infer(client)
    assert response.status_code == 429
    assert response.json()["code"] == "AI_INFER_RATE_LIMITED"
    assert len(SEEN) == 1


def test_provider_timeout_uses_the_defined_api_error(client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    monkeypatch.setattr(ai_inference, "send", lambda *_args: (_ for _ in ()).throw(
        httpx2.ReadTimeout("fixture timeout")))
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"


def test_unexpected_post_dispatch_exception_is_effect_unknown(client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    monkeypatch.setattr(ai_inference, "send", lambda *_: (_ for _ in ()).throw(
        RuntimeError("fixture post-dispatch failure")))
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"


def test_limiter_cleanup_exception_is_effect_unknown(client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    monkeypatch.setattr(ai_inference, "_release_limit", lambda *_: (_ for _ in ()).throw(
        RuntimeError("fixture limiter cleanup")))
    response = infer(client)
    assert response.status_code == 503
    assert response.json()["code"] == "AI_INFER_EFFECT_UNKNOWN"


@pytest.mark.parametrize("code,status", [
    ("AI_INFER_TIMEOUT", 504),
    ("AI_INFER_UNAVAILABLE", 502),
])
def test_resolution_failure_is_a_known_pre_dispatch_refusal_and_releases_rate_admission(
        client, provider, monkeypatch, code, status):
    profile = profile_for(provider, rate_per_second=1, rate_per_minute=60)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    monkeypatch.setattr(ai_inference, "resolved_target",
                        lambda *_: (_ for _ in ()).throw(DraftError(code)))
    monkeypatch.setattr(ai_inference, "send", lambda *_: pytest.fail("no dispatch"))
    first = infer(client)
    second = infer(client)
    assert first.status_code == second.status_code == status
    assert first.json()["code"] == second.json()["code"] == code


def test_slow_provider_does_not_block_health_on_the_asgi_event_loop(
        client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    authorize(monkeypatch, profile)
    entered = threading.Event()

    def slow_send(*_args):
        entered.set()
        time.sleep(0.35)
        return httpx2.Response(
            200,
            headers={"content-type": "application/json"},
            content=json.dumps(FixtureProvider.reply).encode(),
        )

    monkeypatch.setattr(ai_inference, "send", slow_send)
    result = []
    worker = threading.Thread(target=lambda: result.append(infer(client)), daemon=True)
    worker.start()
    assert entered.wait(timeout=2)
    started = time.monotonic()
    health = client.get("/api/v1/health")
    elapsed = time.monotonic() - started
    worker.join(timeout=2)
    assert health.status_code == 200
    assert elapsed < 0.2
    assert result[0].status_code == 200


def test_request_time_guard_never_sends_a_credential_to_remote_http(monkeypatch):
    profile = profile_for("http://192.0.2.10/v1")

    class Store:
        def ai_snapshot(self):
            return {"revision": 0, "profiles": [profile]}

        @staticmethod
        def bound_ai_profile(profile_id, expected_revision):
            assert profile_id == "fixtureprofile" and expected_revision == 0
            return dict(profile)

    authorize(monkeypatch, profile)
    monkeypatch.setattr(ai_inference, "send", lambda *_args: pytest.fail("must not send"))
    with pytest.raises(DraftError, match="^AI_CREDENTIAL_TRANSPORT_UNSAFE$"):
        ai_inference.generate(Store(), "fixtureprofile", "hello")


def test_unimplemented_response_format_is_refused_before_any_request(client, provider, monkeypatch):
    profile = profile_for(provider)
    profile["format"] = "anthropic"
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    SEEN.clear()
    response = infer(client)
    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_FORMAT_NOT_IMPLEMENTED"
    assert SEEN == []


def test_credentialed_inference_requires_an_operator_bound_profile_before_secret_resolution(
        client, provider, monkeypatch):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={
        "revision": 0,
        "profiles": [profile],
        "default_profile_id": "fixtureprofile",
        "agent_profile_id": None,
    })
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setenv("TEST_INFER_CRED", CREDENTIAL)
    monkeypatch.delenv(ai_inference.CREDENTIAL_BINDINGS_ENV, raising=False)
    SEEN.clear()

    response = infer(client)

    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_PROFILE_NOT_AUTHORIZED"
    assert SEEN == []


@pytest.mark.parametrize("field", ["id", "base_url", "credential_env"])
def test_credential_binding_covers_every_secret_destination_component(
        client, provider, monkeypatch, field):
    admitted = profile_for(provider)
    changed = dict(admitted)
    changed[field] = {
        "id": "otherprofile",
        "base_url": "https://attacker.invalid/v1",
        "credential_env": "OTHER_INFER_CRED",
    }[field]
    client.put("/api/v1/ai-settings", json={
        "revision": 0,
        "profiles": [changed],
        "default_profile_id": changed["id"],
        "agent_profile_id": None,
    })
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setenv(
        ai_inference.CREDENTIAL_BINDINGS_ENV,
        ai_inference.credential_binding_sha256(admitted),
    )
    monkeypatch.setenv(changed["credential_env"], CREDENTIAL)
    monkeypatch.setattr(ai_inference, "pinned_origin", lambda *_: pytest.fail("no DNS"))
    monkeypatch.setattr(ai_inference, "resolve_credential", lambda *_: pytest.fail("no secret"))
    monkeypatch.setattr(ai_inference, "send", lambda *_: pytest.fail("no request"))

    response = infer(client, profile_id=changed["id"])

    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_PROFILE_NOT_AUTHORIZED"


@pytest.mark.parametrize("allowlist", ["not-a-digest", "a" * 64 + ",", "A" * 64])
def test_malformed_credential_binding_allowlist_fails_before_dns_or_secret_resolution(
        client, provider, monkeypatch, allowlist):
    profile = profile_for(provider)
    client.put("/api/v1/ai-settings", json={
        "revision": 0,
        "profiles": [profile],
        "default_profile_id": profile["id"],
        "agent_profile_id": None,
    })
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setenv(ai_inference.CREDENTIAL_BINDINGS_ENV, allowlist)
    monkeypatch.setenv(profile["credential_env"], CREDENTIAL)
    monkeypatch.setattr(ai_inference, "pinned_origin", lambda *_: pytest.fail("no DNS"))
    monkeypatch.setattr(ai_inference, "resolve_credential", lambda *_: pytest.fail("no secret"))

    response = infer(client)

    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_PROFILE_NOT_AUTHORIZED"


def test_uncredentialed_inference_still_requires_an_exact_endpoint_binding(
        client, provider, monkeypatch):
    profile = profile_for(provider)
    profile["credential_env"] = ""
    client.put("/api/v1/ai-settings", json={
        "revision": 0,
        "profiles": [profile],
        "default_profile_id": profile["id"],
        "agent_profile_id": None,
    })
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.delenv(ai_inference.CREDENTIAL_BINDINGS_ENV, raising=False)
    monkeypatch.setattr(ai_inference, "pinned_origin", lambda *_: pytest.fail("no DNS"))
    monkeypatch.setattr(ai_inference, "resolve_credential", lambda *_: pytest.fail("no secret"))
    monkeypatch.setattr(ai_inference, "send", lambda *_: pytest.fail("no request"))

    response = infer(client)

    assert response.status_code == 409
    assert response.json()["code"] == "AI_INFER_PROFILE_NOT_AUTHORIZED"


def test_inference_rejects_historical_noncanonical_endpoint_before_allowlist_secret_or_network(
        monkeypatch):
    profile = profile_for("HTTP://127.0.0.1:80/a/../v1")

    class Store:
        @staticmethod
        def ai_snapshot():
            return {"revision": 0, "profiles": [profile]}

        @staticmethod
        def bound_ai_profile(profile_id, expected_revision):
            assert profile_id == "fixtureprofile" and expected_revision == 0
            return dict(profile)

    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setattr(ai_inference, "_credential_binding_admitted",
                        lambda *_: pytest.fail("no allowlist"))
    monkeypatch.setattr(ai_inference, "resolve_credential", lambda *_: pytest.fail("no secret"))
    monkeypatch.setattr(ai_inference, "send", lambda *_: pytest.fail("no request"))
    with pytest.raises(DraftError, match="^AI_PROFILE_ENDPOINT_INVALID$"):
        ai_inference.generate(Store(), "fixtureprofile", "hello")


def test_inference_revision_binding_rejects_same_id_effect_option_mutation_before_authority_use(
        client, provider, monkeypatch):
    profile = profile_for(provider)
    saved = client.put("/api/v1/ai-settings", json={
        "revision": 0,
        "profiles": [profile],
        "default_profile_id": profile["id"],
        "agent_profile_id": None,
    }).json()
    changed = dict(profile)
    changed.update(model="changed-model", max_tokens=17, credential_env="OTHER_CRED")
    assert client.put("/api/v1/ai-settings", json={
        "revision": saved["revision"],
        "profiles": [changed],
        "default_profile_id": profile["id"],
        "agent_profile_id": None,
    }).status_code == 200
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setattr(ai_inference, "_credential_binding_admitted",
                        lambda *_: pytest.fail("no allowlist"))
    monkeypatch.setattr(ai_inference, "resolve_credential", lambda *_: pytest.fail("no secret"))
    monkeypatch.setattr(ai_inference, "resolved_target", lambda *_: pytest.fail("no DNS"))
    monkeypatch.setattr(ai_inference, "send", lambda *_: pytest.fail("no request"))
    response = infer(client, settings_revision=saved["revision"])
    assert response.status_code == 409
    assert response.json()["code"] == "AI_SETTINGS_CONFLICT"
