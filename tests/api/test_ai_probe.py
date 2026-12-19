"""Admitted outbound AI probe: one owned request, no inference, no credential reflection."""

import json
from copy import deepcopy

import httpx2
import pytest
from fastapi.testclient import TestClient

from aiddos.api import ai_probe
from aiddos.api.app import create_app
from aiddos.api.errors import DraftError

URL = "/api/v1/ai-settings"
CREDENTIAL = "SECRET-CREDENTIAL-VALUE"
PROFILE = {
    "id": "llm-first",
    "name": "First model",
    "format": "openai",
    "model": "vendor/model-literal",
    "base_url": "http://127.0.0.1:1234/v1",
    "credential_env": "PROBE_TOKEN",
    "rate_per_second": 0,
    "rate_per_minute": 0,
    "context_window_k": 0,
    "streaming": True,
    "max_tokens": 0,
    "max_tokens_field": "",
    "thinking_type": "",
    "reasoning_effort": "",
    "retry": {key: {"attempts": 0, "interval_ms": 0} for key in ("connect", "empty", "stream")},
}
IMAGE = {"revision": 0, "profiles": [deepcopy(PROFILE)], "default_profile_id": None,
         "agent_profile_id": None}


def probe_body(profile_id="llm-first", settings_revision=1):
    return {"profile_id": profile_id, "settings_revision": settings_revision}


def probe_client(monkeypatch, state_path, *, admitted=True, credential=None):
    if admitted:
        monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    else:
        monkeypatch.delenv("DDOSPECTOR_AI_OUTBOUND", raising=False)
    if credential is None:
        monkeypatch.delenv("PROBE_TOKEN", raising=False)
    else:
        monkeypatch.setenv("PROBE_TOKEN", credential)
    return TestClient(
        create_app(state_path=state_path), base_url="http://localhost",
        raise_server_exceptions=False,
    )


@pytest.fixture
def recorder(monkeypatch):
    calls = []

    def send(target, headers, extensions=None):
        calls.append({"target": target, "headers": dict(headers)})
        return httpx2.Response(
            200,
            headers={"content-type": "application/json"},
            content=b'{"data":[{"id":"vendor/model-literal"}]}',
            request=httpx2.Request("GET", target),
        )

    monkeypatch.setattr(ai_probe, "send", send)
    return calls


def test_capability_is_closed_without_explicit_admission(client, state_path):
    response = client.get(URL + "/capability")
    assert response.status_code == 200
    assert response.json() == {"outbound_enabled": False}
    for route in ("/test", "/models"):
        denied = client.post(URL + route, json=probe_body())
        assert denied.status_code == 409
        assert denied.json()["code"] == "AI_CONNECTION_NOT_AVAILABLE"
    assert not state_path.exists()


def test_denial_precedes_body_validation_while_closed(client, state_path):
    for body in (b"", b"not-json", b'{"x":1,"x":2}'):
        response = client.post(URL + "/test", content=body,
                               headers={"content-type": "application/json"})
        assert response.status_code == 409
        assert response.json()["code"] == "AI_CONNECTION_NOT_AVAILABLE"


def test_admission_requires_the_exact_single_flag(monkeypatch):
    for flag in ("", "0"):
        monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", flag)
        assert ai_probe.authority().outbound_enabled is False
    for flag in ("yes", "2", " 1"):
        monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", flag)
        with pytest.raises(ValueError):
            ai_probe.authority()
        # The request path never admits an invalid value; it reports closed and stays denied.
        assert ai_probe.request_authority().outbound_enabled is False


def test_probe_target_is_the_pinned_literal_origin_and_sends_the_reference_only(
        monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    response = client.post(URL + "/test", json=probe_body())
    assert response.status_code == 200
    result = response.json()
    assert set(result) == {"probe", "endpoint", "status", "latency_ms", "credential"}
    assert result["probe"] == "connection"
    assert result["endpoint"] == "http://127.0.0.1:1234/v1"
    assert result["status"] == 200 and result["credential"] == "reference_resolved"
    assert result["latency_ms"] >= 0
    assert len(recorder) == 1
    assert recorder[0]["target"] == "http://127.0.0.1:1234/v1/models"
    assert recorder[0]["headers"]["Authorization"] == f"Bearer {CREDENTIAL}"
    assert recorder[0]["headers"]["Accept"] == "application/json"
    assert recorder[0]["headers"]["Accept-Encoding"] == "identity"
    assert CREDENTIAL not in response.text


def test_model_discovery_returns_the_strict_bounded_list(monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    response = client.post(URL + "/models", json=probe_body())
    assert response.status_code == 200
    assert response.json() == {
        "probe": "models",
        "endpoint": "http://127.0.0.1:1234/v1",
        "status": 200,
        "credential": "reference_resolved",
        "models": [{"id": "vendor/model-literal"}],
    }


@pytest.mark.parametrize("raw", [
    b'{"data":[{"id":"\\ud800"}]}',
    b'{"data":[{"id":"\\udfff"}]}',
])
def test_model_discovery_rejects_lone_surrogates_as_protocol_errors(
        monkeypatch, state_path, raw):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    monkeypatch.setattr(ai_probe, "send", lambda target, headers, extensions=None: httpx2.Response(
        200, headers={"content-type": "application/json"}, content=raw,
        request=httpx2.Request("GET", target),
    ))
    response = client.post(URL + "/models", json=probe_body())
    assert response.status_code == 502
    assert response.json()["code"] == "AI_PROBE_PROTOCOL"


def test_model_discovery_accepts_valid_astral_scalar(monkeypatch, state_path):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    monkeypatch.setattr(ai_probe, "send", lambda target, headers, extensions=None: httpx2.Response(
        200, headers={"content-type": "application/json"},
        content=json.dumps({"data": [{"id": "model-😀"}]}).encode(),
        request=httpx2.Request("GET", target),
    ))
    response = client.post(URL + "/models", json=probe_body())
    assert response.status_code == 200
    assert response.json()["models"] == [{"id": "model-😀"}]


def test_missing_reference_stops_before_any_request(monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential=None)
    assert client.put(URL, json=IMAGE).status_code == 200
    response = client.post(URL + "/test", json=probe_body())
    assert response.status_code == 503 and response.json()["code"] == "AI_CREDENTIAL_UNAVAILABLE"
    assert recorder == []


def test_profile_without_a_reference_probes_without_authorization(
        monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    saved = client.put(URL, json={**IMAGE, "profiles": [{**PROFILE, "credential_env": ""}]})
    assert saved.status_code == 200
    response = client.post(URL + "/models", json=probe_body())
    assert response.status_code == 200 and response.json()["credential"] == "none"
    assert "Authorization" not in recorder[0]["headers"]


def test_reference_length_and_form_are_bounded(monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential="x" * 257)
    assert client.put(URL, json=IMAGE).status_code == 200
    response = client.post(URL + "/test", json=probe_body())
    assert response.status_code == 503 and response.json()["code"] == "AI_CREDENTIAL_UNAVAILABLE"
    assert recorder == []


def test_probe_failures_use_fixed_codes(monkeypatch, state_path):
    cases = {
        401: "AI_PROBE_UNAVAILABLE",
        500: "AI_PROBE_UNAVAILABLE",
    }
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    for status, code in cases.items():
        monkeypatch.setattr(
            ai_probe,
            "send",
            lambda target, headers, extensions=None, s=status: httpx2.Response(
                s, headers={"content-type": "application/json"}, content=b"{}",
                request=httpx2.Request("GET", target)
            ),
        )
        response = client.post(URL + "/test", json=probe_body())
        assert response.status_code == 502 and response.json()["code"] == code

    monkeypatch.setattr(ai_probe, "send", lambda target, headers, extensions=None: httpx2.Response(
        200, headers={"content-type": "text/html"}, content=b"<html>",
        request=httpx2.Request("GET", target)))
    response = client.post(URL + "/test", json=probe_body())
    assert response.json()["code"] == "AI_PROBE_PROTOCOL"

    monkeypatch.setattr(ai_probe, "send", lambda target, headers, extensions=None: httpx2.Response(
        200, headers={"content-type": "application/json"},
        content=b'{"data":[{"id":"x","extra":1}]}', request=httpx2.Request("GET", target)))
    response = client.post(URL + "/test", json=probe_body())
    assert response.json()["code"] == "AI_PROBE_PROTOCOL"

    monkeypatch.setattr(ai_probe, "send", lambda target, headers, extensions=None: httpx2.Response(
        200, headers={"content-type": "application/json"},
        content=b'{"data":[' + b'{"id":"' + b"x" * 70000 + b'"}]}',
        request=httpx2.Request("GET", target)))
    response = client.post(URL + "/test", json=probe_body())
    assert response.status_code == 413 and response.json()["code"] == "AI_PROBE_TOO_LARGE"

    def timeout(target, headers, extensions=None):
        raise httpx2.ConnectTimeout("no connect", request=httpx2.Request("GET", target))

    monkeypatch.setattr(ai_probe, "send", timeout)
    response = client.post(URL + "/test", json=probe_body())
    assert response.status_code == 504 and response.json()["code"] == "AI_PROBE_TIMEOUT"


def test_probe_never_writes_state_and_never_claims_health(monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    before = state_path.read_bytes()
    response = client.post(URL + "/test", json=probe_body())
    assert response.status_code == 200
    assert state_path.read_bytes() == before
    assert client.get(URL).json()["connection_status"] == "not_tested"
    assert [event["action"] for event in json.loads(state_path.read_text())["audit"]] == [
        "ai_settings.updated"
    ]


def test_probe_requires_an_existing_profile_and_exact_input(monkeypatch, state_path, recorder):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    missing = client.post(URL + "/test", json=probe_body("llm-other"))
    assert missing.status_code == 404 and missing.json()["code"] == "AI_PROFILE_NOT_FOUND"
    bad = client.post(URL + "/test", json={**probe_body(), "extra": 1})
    assert bad.status_code == 422 and bad.json()["code"] == "VALIDATION_ERROR"
    # Both failures stop before any outbound request.
    assert recorder == []


def test_probe_revision_binding_rejects_same_id_profile_mutation_before_secret_or_network(
        monkeypatch, state_path):
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    saved = client.put(URL, json=IMAGE).json()
    changed = deepcopy(saved)
    changed["profiles"][0]["credential_env"] = "OTHER_TOKEN"
    assert client.put(URL, json={
        "revision": saved["revision"],
        "profiles": changed["profiles"],
        "default_profile_id": None,
        "agent_profile_id": None,
    }).status_code == 200
    monkeypatch.setattr(ai_probe, "resolve_credential", lambda *_: pytest.fail("no secret"))
    monkeypatch.setattr(ai_probe, "resolved_target", lambda *_: pytest.fail("no DNS"))
    monkeypatch.setattr(ai_probe, "send", lambda *_: pytest.fail("no request"))
    response = client.post(URL + "/test", json=probe_body(settings_revision=saved["revision"]))
    assert response.status_code == 409
    assert response.json()["code"] == "AI_SETTINGS_CONFLICT"


def test_probe_rejects_a_historical_noncanonical_endpoint_before_secret_or_network(
        monkeypatch):
    profile = {**deepcopy(PROFILE), "base_url": "HTTP://127.0.0.1:80/a/../v1"}

    class Store:
        @staticmethod
        def ai_snapshot():
            return {"revision": 0, "profiles": [profile]}

        @staticmethod
        def bound_ai_profile(profile_id, expected_revision):
            assert profile_id == "llm-first" and expected_revision == 0
            return deepcopy(profile)

    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setattr(ai_probe, "resolve_credential", lambda *_: pytest.fail("no secret"))
    monkeypatch.setattr(ai_probe, "send", lambda *_: pytest.fail("no request"))
    with pytest.raises(DraftError, match="^AI_PROFILE_ENDPOINT_INVALID$"):
        ai_probe.probe(Store(), "llm-first", "connection")


def test_legacy_authority_name_does_not_admit_the_probe(monkeypatch):
    monkeypatch.delenv("DDOSPECTOR_AI_OUTBOUND", raising=False)
    monkeypatch.setenv("AIDDOS_AI_OUTBOUND", "1")
    assert ai_probe.authority().outbound_enabled is False


def test_invalid_flag_value_leaves_the_request_path_denied(monkeypatch, state_path):
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "maybe")
    client = TestClient(create_app(state_path=state_path), base_url="http://localhost",
                        raise_server_exceptions=False)
    response = client.post(URL + "/test", json={"profile_id": PROFILE["id"]})
    assert response.status_code == 409
    assert response.json()["code"] == "AI_CONNECTION_NOT_AVAILABLE"


def test_transfer_cap_is_enforced_before_the_body_is_complete(monkeypatch, state_path):
    """A hostile origin must not be able to stream past the cap inside the read window."""

    class Chunked:
        status_code = 200
        headers = {"content-type": "application/json"}

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def iter_bytes(self):
            for _ in range(8):
                yield b"x" * 40960

    class FakeClient:
        def __init__(self, *args, **kwargs):
            assert kwargs.get("trust_env") is False
            assert kwargs.get("follow_redirects") is False

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def stream(self, method, url, headers=None, extensions=None):
            assert extensions == {}
            return Chunked()

    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    monkeypatch.setattr(httpx2, "Client", FakeClient)
    client = probe_client(monkeypatch, state_path, credential=CREDENTIAL)
    assert client.put(URL, json=IMAGE).status_code == 200
    response = client.post(URL + "/models", json=probe_body())
    assert response.status_code == 413
    assert response.json()["code"] == "AI_PROBE_TOO_LARGE"
