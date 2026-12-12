"""Model inference is closed without the operator outbound authority. When admitted, one bounded
request is made and the answer reported is the actual server response. The provider here is a test
fixture; no real model is contacted and the credential value is never reflected."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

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


def profile_for(base_url):
    return {
        "id": "fixtureprofile",
        "name": "Fixture",
        "format": "openai",
        "model": "fixture-model",
        "base_url": base_url,
        "credential_env": "TEST_INFER_CRED",
        "rate_per_second": 1,
        "rate_per_minute": 60,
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


def infer(client, profile_id="fixtureprofile", prompt="count the records"):
    return client.post("/api/v1/ai/inference", json={"profile_id": profile_id, "prompt": prompt})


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


def test_admitted_inference_reports_the_actual_provider_answer(client, provider, monkeypatch):
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile_for(provider)],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()  # this test intentionally reaches the loopback fixture provider
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setenv("TEST_INFER_CRED", CREDENTIAL)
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


def test_protocol_and_empty_answers_are_refusals_not_substituted_text(
        client, provider, monkeypatch):
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile_for(provider)],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setenv("TEST_INFER_CRED", CREDENTIAL)
    FixtureProvider.reply = {"choices": [{"index": 0,
                                          "message": {"role": "assistant", "content": ""},
                                          "finish_reason": "stop"}]}
    response = infer(client)
    assert response.status_code == 502
    assert response.json()["code"] == "AI_INFER_EMPTY"

    FixtureProvider.reply = {"not_a_completion": True}
    response = infer(client)
    assert response.status_code == 502
    assert response.json()["code"] == "AI_INFER_PROTOCOL"


def test_named_reference_that_cannot_be_resolved_makes_no_request(client, provider, monkeypatch):
    client.put("/api/v1/ai-settings", json={"revision": 0, "profiles": [profile_for(provider)],
                                            "default_profile_id": "fixtureprofile",
                                            "agent_profile_id": None})
    monkeypatch.undo()
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.delenv("TEST_INFER_CRED", raising=False)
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
