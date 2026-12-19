"""HTTP adapter for the operator-gated LIVE baseline vertical."""

import hashlib
import json
import os
import threading
from base64 import urlsafe_b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from time import time_ns
from uuid import uuid4

import pytest

from aiddos.api import live_api
from aiddos.api.errors import DraftError
from aiddos.api.operator_confirmation import ConfirmationRegistry
from aiddos.lab import live, live_gate, profile

SITE = {
    "site_id": "api-fixture-site",
    "dut_id": "api-fixture-dut",
    "sink_id": "api-fixture-sink",
    "isolation_ref": "api-fixture-isolation",
}


def canonical(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def digest(value: dict) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


class BaselineHandler(BaseHTTPRequestHandler):
    seen = []

    def log_message(self, format, *args):
        del format, args

    def do_GET(self):
        type(self).seen.append((self.command, self.path, self.headers.get("Host")))
        body = b"owned-live-baseline"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture
def baseline_server():
    BaselineHandler.seen = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), BaselineHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def live_profile(port: int) -> dict:
    value = profile.template()
    value["target"].update(
        connect_ipv4="127.0.0.1",
        port=port,
        scheme="http",
        http_host="localhost",
        path="/baseline",
        ca_file=None,
    )
    value["source"].update(bind_ipv4="127.0.0.1", interface="lo")
    value["budget"].update(max_attempts=1, min_interval_ms=1000, concurrency=1,
                           request_timeout_ms=3000, overall_timeout_ms=30000, retries=0)
    value["expected"].update(
        http_status=200,
        body_sha256=hashlib.sha256(b"owned-live-baseline").hexdigest(),
    )
    return value


def gate(profile_value: dict) -> dict:
    return {
        "schema_version": 1,
        "kind": "LIVE_GATE",
        "m3_accepted": True,
        "m5_passed": list(live_gate.M5_ITEMS),
        "decision_ref": "DEC-api-live-0001",
        "decided_unix_ms": int(time_ns() // 1_000_000),
        "site": dict(SITE),
        "owned_targets": [profile_value["target"]["connect_ipv4"]],
        "approved_total_requests": 1,
        "stage_order": list(live_gate.STAGE_ORDER),
    }


def authority(prepared: dict, profile_value: dict) -> dict:
    now = int(time_ns() // 1_000_000)
    return {
        "schema_version": 1,
        "scope": "LOCAL_BASELINE_CALLBACK_ONLY",
        "profile_sha256": digest(profile_value),
        "site": dict(SITE),
        "owner": {
            "state_directory": prepared["state_directory"],
            "st_dev": prepared["st_dev"],
            "st_ino": prepared["st_ino"],
        },
        "not_before_unix_ms": now - 100,
        "expires_unix_ms": now + 60000,
        "budget": dict(profile_value["budget"]),
    }


def policy() -> dict:
    return {
        "profile_id": "tcpreplay-policy",
        "ip_version": 4,
        "protocol": "TCP",
        "expected_action": "ALLOW",
        "delivery_expectation": "ALLOW",
        "detection_required": False,
        "minimum_delivery_pct": 90,
        "maximum_delivery_pct": 100,
        "evidence_requirements": ["ingress_pcap", "egress_pcap"],
    }


def instrument() -> dict:
    return {
        "schema_version": 1,
        "kind": "INSTRUMENT_ACCEPTANCE",
        "site": dict(SITE),
        "instrument_ref": "api-fixture-instrument",
        "accepted_by": "api-operator",
        "accepted_unix_ms": int(time_ns() // 1_000_000),
        "test_load_allowed": True,
    }


def enable(monkeypatch, root):
    root.mkdir(mode=0o700)
    monkeypatch.setenv("DDOSPECTOR_LIVE_OUTBOUND", "1")
    monkeypatch.setenv("DDOSPECTOR_LIVE_STATE_ROOT", str(root))


def test_closed_live_paths_refuse_before_json_and_state_effect(client, tmp_path, monkeypatch):
    monkeypatch.delenv("DDOSPECTOR_LIVE_OUTBOUND", raising=False)
    monkeypatch.setenv("DDOSPECTOR_LIVE_STATE_ROOT", str(tmp_path / "must-not-exist"))
    for route in ("/api/v1/live/preflight", "/api/v1/runs"):
        response = client.post(route, content=b"not-json",
                               headers={"Content-Type": "application/json"})
        assert response.status_code == 409
        assert response.json()["code"] == "LIVE_NOT_AVAILABLE"
    assert list(tmp_path.iterdir()) == []


def test_prepared_state_can_be_discarded_and_the_empty_state_count_is_bounded(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    }).json()
    response = client.request(
        "DELETE",
        f"/api/v1/live/preflight/{prepared['state_ref']}",
        json={
            "state_ref": prepared["state_ref"],
            "st_dev": prepared["st_dev"],
            "st_ino": prepared["st_ino"],
        },
    )
    assert response.status_code == 200
    assert response.json() == {"status": "DISCARDED", "state_ref": prepared["state_ref"]}
    assert list(root.iterdir()) == []

    for _ in range(live_api.MAX_PREPARED_STATES):
        (root / f"{uuid4()}-{'a' * 64}").mkdir(mode=0o700)
    refused = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    })
    assert refused.status_code == 409
    assert refused.json()["code"] == "LIVE_PREPARED_LIMIT"
    assert len(list(root.iterdir())) == live_api.MAX_PREPARED_STATES


def test_stale_empty_preflight_states_are_retired_before_capacity_is_checked(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    legacy = root / str(uuid4())
    legacy.mkdir(mode=0o700)
    for _ in range(live_api.MAX_PREPARED_STATES):
        stale = root / f"{uuid4()}-{'a' * 64}"
        stale.mkdir(mode=0o700)
        os.utime(stale, (0, 0))
    value = live_profile(8080)
    response = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    })
    assert response.status_code == 200
    prepared = response.json()
    assert [item.name for item in root.iterdir()] == [prepared["state_ref"]]


def test_live_bundle_validation_confirmation_executes_load_and_verdict(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    value["budget"]["max_attempts"] = 3
    prepared_response = client.post("/api/v1/live/preflight", json={"profile": value})
    assert prepared_response.status_code == 200, prepared_response.json()
    prepared = prepared_response.json()
    gate_value = gate(value)
    gate_value["approved_total_requests"] = 3
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate_value,
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": dict(policy(), evidence_requirements=["service_probe"]),
        "instrument_acceptance": instrument(),
        "test_load_plan": {
            "schema_version": 1,
            "kind": "TEST_LOAD_PLAN",
            "requests": 2,
            "interval_ms": 1000,
        },
        "verdict_plan": {
            "schema_version": 1,
            "kind": "DETERMINISTIC_VERDICT_PLAN",
            "enabled": True,
            "scope": "SERVICE_PROBE_ONLY",
        },
    }
    validated = client.post("/api/v1/live/validate", json=bundle)
    assert validated.status_code == 200, validated.json()
    assert validated.json()["summary"] == {
        "confirmed_by": "operator",
        "request": bundle,
        "request_plan": {
            "baseline_attempts_reserved": 1,
            "test_load_requests": 2,
            "approved_total_requests": 3,
            "deterministic_verdict": True,
        },
    }
    assert BaselineHandler.seen == []
    confirmed = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    )
    assert confirmed.status_code == 200
    response = client.post("/api/v1/runs", json={
        **bundle,
        "confirmation_token": confirmed.json()["confirmation_token"],
    })
    assert response.status_code == 200, response.json()
    result = response.json()
    assert result["status"] == "EXECUTED"
    assert result["test_load_generated"] == 2
    assert result["defense_verdict"] == "SERVICE_PROBE_SATISFIED"
    assert result["verdict_authority"] == "DETERMINISTIC_RULE_ENGINE"
    assert len(BaselineHandler.seen) == 3


def test_live_validation_binds_the_confirmation_actor_without_consuming_on_mismatch(
        client, tmp_path, monkeypatch):
    BaselineHandler.seen = []
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    validated = client.post(
        "/api/v1/live/validate",
        json=bundle,
        headers={"X-DDoSpector-Confirmed-By": "b3BlcmF0b3ItYQ"},
    )
    assert validated.status_code == 200, validated.json()
    assert validated.json()["summary"]["confirmed_by"] == "operator-a"

    mismatch = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-b"},
    )
    assert mismatch.status_code == 409
    assert mismatch.json()["code"] == "OPERATOR_CONFIRMATION_MISMATCH"
    assert BaselineHandler.seen == []

    confirmed = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator-a"},
    )
    assert confirmed.status_code == 200
    assert BaselineHandler.seen == []


@pytest.mark.parametrize("encoded", ["YR", "YQ=", "A", "a" * 343])
def test_live_validation_rejects_noncanonical_or_oversized_actor_headers(
        client, tmp_path, monkeypatch, encoded):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"], "profile": value,
        "gate": gate(value), "authority": authority(prepared, value),
        "site_binding": dict(SITE), "policy": policy(),
        "instrument_acceptance": None, "test_load_plan": None, "verdict_plan": None,
    }
    refused = client.post(
        "/api/v1/live/validate", json=bundle,
        headers={"X-DDoSpector-Confirmed-By": encoded},
    )
    assert refused.status_code == 422
    assert refused.json()["code"] == "LIVE_REQUEST_INVALID"


def test_live_actor_header_accepts_canonical_unpadded_base64url():
    assert live_api._confirmed_actor("YQ") == "a"


def test_live_actor_header_accepts_64_astral_scalars_and_rejects_plus_one():
    exact = "🌍" * 64
    exact_encoded = urlsafe_b64encode(exact.encode()).rstrip(b"=").decode("ascii")
    assert len(exact.encode()) == 256
    assert live_api._confirmed_actor(exact_encoded) == exact

    too_many = "🌍" * 65
    too_many_encoded = urlsafe_b64encode(too_many.encode()).rstrip(b"=").decode("ascii")
    with pytest.raises(DraftError) as failure:
        live_api._confirmed_actor(too_many_encoded)
    assert failure.value.code == "LIVE_REQUEST_INVALID"


def test_live_validation_rejects_non_scalar_policy_text_without_a_receipt(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": dict(policy(), profile_id="\ud800"),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    raw = json.dumps(bundle, separators=(",", ":")).encode()
    confirmations = ConfirmationRegistry()

    with pytest.raises(DraftError) as failure:
        live_api.validate_execution(raw, confirmations)
    assert failure.value.code == "LIVE_REQUEST_INVALID"
    assert confirmations._validations == {}

    response = client.post(
        "/api/v1/live/validate",
        content=raw,
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "LIVE_REQUEST_INVALID"
    assert list((root / prepared["state_ref"]).iterdir()) == []


def test_live_validation_summary_reserves_only_gate_available_baseline_requests(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    value["budget"]["max_attempts"] = 3
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    gate_value = gate(value)
    gate_value["approved_total_requests"] = 2
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate_value,
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": instrument(),
        "test_load_plan": {
            "schema_version": 1,
            "kind": "TEST_LOAD_PLAN",
            "requests": 1,
            "interval_ms": 1000,
        },
        "verdict_plan": None,
    }

    validated = client.post("/api/v1/live/validate", json=bundle)

    assert validated.status_code == 200, validated.json()
    assert validated.json()["summary"]["request_plan"]["baseline_attempts_reserved"] == 1
    assert BaselineHandler.seen == []


def test_live_validation_summary_changes_with_effect_relevant_target_path(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    original = client.post("/api/v1/live/validate", json=bundle)
    changed_profile = json.loads(json.dumps(value))
    changed_profile["target"]["path"] = "/different-service"
    changed_prepared = client.post(
        "/api/v1/live/preflight", json={"profile": changed_profile}
    ).json()
    changed = {
        **bundle,
        "state_ref": changed_prepared["state_ref"],
        "profile": changed_profile,
        "gate": gate(changed_profile),
        "authority": authority(changed_prepared, changed_profile),
    }

    changed_response = client.post("/api/v1/live/validate", json=changed)

    assert original.status_code == 200
    assert changed_response.status_code == 200
    assert original.json()["summary"] != changed_response.json()["summary"]
    assert original.json()["summary"]["request"]["profile"]["target"]["path"] == "/baseline"
    assert changed_response.json()["summary"]["request"]["profile"]["target"]["path"] \
        == "/different-service"


def test_deterministic_verdict_rejects_allow_policy_that_excludes_complete_delivery(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    value["budget"]["max_attempts"] = 3
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    gate_value = gate(value)
    gate_value["approved_total_requests"] = 3
    incompatible = dict(
        policy(),
        evidence_requirements=["service_probe"],
        maximum_delivery_pct=99,
    )
    response = client.post("/api/v1/live/validate", json={
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate_value,
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": incompatible,
        "instrument_acceptance": instrument(),
        "test_load_plan": {
            "schema_version": 1,
            "kind": "TEST_LOAD_PLAN",
            "requests": 2,
            "interval_ms": 1000,
        },
        "verdict_plan": {
            "schema_version": 1,
            "kind": "DETERMINISTIC_VERDICT_PLAN",
            "enabled": True,
            "scope": "SERVICE_PROBE_ONLY",
        },
    })

    assert response.status_code == 422
    assert response.json()["code"] == "POLICY_SHAPE_INVALID"


def test_live_request_envelope_limit_precedes_state_and_network_effects(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    preflight_body = canonical({"profile": value})
    oversized_preflight = preflight_body + b" " * (
        live_api.MAX_REQUEST_BYTES + 1 - len(preflight_body)
    )
    refused_preflight = client.post(
        "/api/v1/live/preflight",
        content=oversized_preflight,
        headers={"Content-Type": "application/json"},
    )
    assert refused_preflight.status_code == 413
    assert refused_preflight.json()["code"] == "LIVE_REQUEST_TOO_LARGE"
    assert list(root.iterdir()) == []

    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    validated = client.post("/api/v1/live/validate", json=bundle).json()
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    ).json()
    execution = {**bundle, "confirmation_token": receipt["confirmation_token"]}
    execution_body = canonical(execution)
    oversized_execution = execution_body + b" " * (
        live_api.MAX_REQUEST_BYTES + 1 - len(execution_body)
    )
    refused_execution = client.post(
        "/api/v1/runs",
        content=oversized_execution,
        headers={"Content-Type": "application/json"},
    )
    assert refused_execution.status_code == 413
    assert refused_execution.json()["code"] == "LIVE_REQUEST_TOO_LARGE"
    assert list((root / prepared["state_ref"]).iterdir()) == []
    assert BaselineHandler.seen == []

    retried = client.post("/api/v1/runs", json=execution)
    assert retried.status_code == 200, retried.json()
    assert len(BaselineHandler.seen) == 1


def test_live_validation_rejects_missing_instrument_and_expired_authority_without_state_use(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    value["budget"]["max_attempts"] = 2
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    gate_value = gate(value)
    gate_value["approved_total_requests"] = 2
    base = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate_value,
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": {
            "schema_version": 1,
            "kind": "TEST_LOAD_PLAN",
            "requests": 1,
            "interval_ms": 1000,
        },
        "verdict_plan": None,
    }
    missing = client.post("/api/v1/live/validate", json=base)
    assert missing.status_code == 409
    assert missing.json()["code"] == "INSTRUMENT_NOT_ACCEPTED"
    assert list((root / prepared["state_ref"]).iterdir()) == []

    now = int(time_ns() // 1_000_000)
    expired_authority = dict(base["authority"])
    expired_authority.update(
        not_before_unix_ms=now - 1000,
        expires_unix_ms=now - 1,
    )
    expired = client.post("/api/v1/live/validate", json={
        **base,
        "authority": expired_authority,
        "test_load_plan": None,
    })
    assert expired.status_code == 409
    assert expired.json()["code"] == "EXPIRED"
    assert list((root / prepared["state_ref"]).iterdir()) == []


def test_authority_expiry_between_confirm_and_execute_preserves_token(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    now = int(time_ns() // 1_000_000)
    authority_value = authority(prepared, value)
    authority_value.update(not_before_unix_ms=now - 100, expires_unix_ms=now + 10)
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority_value,
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    validated = client.post("/api/v1/live/validate", json=bundle).json()
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    ).json()
    monkeypatch.setattr(live_api, "time_ns", lambda: (now + 20) * 1_000_000)
    expired = client.post("/api/v1/runs", json={
        **bundle,
        "confirmation_token": receipt["confirmation_token"],
    })
    assert expired.status_code == 409
    assert expired.json()["code"] == "EXPIRED"
    assert list((root / prepared["state_ref"]).iterdir()) == []
    authority_value["expires_unix_ms"] = now + 60000
    mismatch = client.post("/api/v1/runs", json={
        **bundle,
        "authority": authority_value,
        "confirmation_token": receipt["confirmation_token"],
    })
    assert mismatch.status_code == 409
    assert mismatch.json()["code"] == "OPERATOR_CONFIRMATION_MISMATCH"


def test_admission_failure_before_claim_preserves_confirmation_token(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    validated = client.post("/api/v1/live/validate", json=bundle).json()
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    ).json()
    original_admit = live_api.session.SessionOwner.admit.__func__

    def refuse_before_claim(cls, *_args, **_kwargs):
        raise live_api.session.SessionError("AUTHORITY_MISMATCH")

    monkeypatch.setattr(
        live_api.session.SessionOwner,
        "admit",
        classmethod(refuse_before_claim),
    )
    first = client.post("/api/v1/runs", json={
        **bundle,
        "confirmation_token": receipt["confirmation_token"],
    })
    assert first.status_code == 409
    assert first.json()["code"] == "AUTHORITY_MISMATCH"
    assert list((root / prepared["state_ref"]).iterdir()) == []

    monkeypatch.setattr(
        live_api.session.SessionOwner,
        "admit",
        classmethod(original_admit),
    )
    retried = client.post("/api/v1/runs", json={
        **bundle,
        "confirmation_token": receipt["confirmation_token"],
    })
    assert retried.status_code == 200, retried.json()
    assert retried.json()["status"] == "EXECUTED"
    assert len(BaselineHandler.seen) == 1


def test_admission_failure_after_confirmation_consumption_is_effect_unknown(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate(value),
        "authority": authority(prepared, value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    validated = client.post("/api/v1/live/validate", json=bundle).json()
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    ).json()

    def fail_after_claim(cls, *_args, before_claim=None, **_kwargs):
        assert before_claim is not None
        before_claim()
        raise live_api.session.SessionError("AUTHORITY_MISMATCH", cleanup_uncertain=True)

    monkeypatch.setattr(
        live_api.session.SessionOwner,
        "admit",
        classmethod(fail_after_claim),
    )
    execution = {**bundle, "confirmation_token": receipt["confirmation_token"]}
    first = client.post("/api/v1/runs", json=execution)
    assert first.status_code == 503
    assert first.json()["code"] == "LIVE_EFFECT_UNKNOWN"
    second = client.post("/api/v1/runs", json=execution)
    assert second.status_code == 409
    assert second.json()["code"] == "OPERATOR_CONFIRMATION_INVALID"


def test_preflight_state_is_bound_to_the_confirmed_profile(client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    first = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={
        "profile": first,
        "confirmed_profile_sha256": digest(first),
    }).json()
    second = live_profile(8081)
    gate_value = gate(second)
    authority_value = authority(prepared, second)
    response = client.post("/api/v1/live/validate", json={
        "state_ref": prepared["state_ref"],
        "profile": second,
        "gate": gate_value,
        "authority": authority_value,
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    })
    assert response.status_code == 409
    assert response.json()["code"] == "LIVE_STATE_MISMATCH"
    assert list((root / prepared["state_ref"]).iterdir()) == []


def test_live_preflight_requires_an_independent_profile_confirmation(client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    response = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": "a" * 64,
    })
    assert response.status_code == 409
    assert response.json()["code"] == "LIVE_PROFILE_NOT_CONFIRMED"
    assert list(root.iterdir()) == []


def test_admit_cleanup_uncertainty_is_reported_as_retirement_uncertain(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    }).json()
    gate_value = gate(value)
    authority_value = authority(prepared, value)

    def uncertain_admit(*_args, **_kwargs):
        raise live_api.session.SessionError("AUTHORITY_MISMATCH", cleanup_uncertain=True)

    monkeypatch.setattr(live_api.session.SessionOwner, "admit", uncertain_admit)
    response = live_api.execute(json.dumps({
        "state_ref": prepared["state_ref"],
        "profile": value,
        "confirmed_profile_sha256": digest(value),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
    }, separators=(",", ":")).encode())
    body = json.loads(response.body)
    assert response.status_code == 503
    assert body["code"] == "RETIREMENT_UNCERTAIN"


def test_cleanup_uncertainty_overrides_the_original_live_failure(client, tmp_path, monkeypatch):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    assert live_api.request_authority() is True
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    }).json()
    gate_value = gate(value)
    authority_value = authority(prepared, value)

    class UncertainOwner:
        def close(self):
            return False

    def fail_run(*_args, **_kwargs):
        raise live.LiveError("TRANSMITTER_NOT_IMPLEMENTED")

    monkeypatch.setattr(live_api.live_gate, "evaluate", lambda *_args, **_kwargs: {
        "decided_unix_ms": gate_value["decided_unix_ms"],
        "site": dict(SITE),
    })
    monkeypatch.setattr(live_api.session.SessionOwner, "admit",
                        lambda *_args, **_kwargs: UncertainOwner())
    monkeypatch.setattr(live_api.live, "run_vertical", fail_run)
    response = live_api.execute(json.dumps({
        "state_ref": prepared["state_ref"],
        "profile": value,
        "confirmed_profile_sha256": digest(value),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
    }, separators=(",", ":")).encode())
    body = json.loads(response.body)
    assert response.status_code == 503, body
    assert body["code"] == "RETIREMENT_UNCERTAIN"


def test_clean_expired_settlement_preserves_the_actual_live_result(
        client, tmp_path, monkeypatch):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    }).json()
    gate_value = gate(value)
    authority_value = authority(prepared, value)
    closed = []

    class ExpiredOwner:
        def finish(self):
            return {
                "state": "EXPIRED",
                "code": "EXPIRED",
                "retired": True,
                "cleanup_uncertain": False,
            }

        def close(self):
            closed.append(True)
            return True

    monkeypatch.setattr(live_api.session.SessionOwner, "admit",
                        lambda *_args, **_kwargs: ExpiredOwner())
    monkeypatch.setattr(live_api.live, "run_vertical", lambda *_args, **_kwargs: {
        "baseline_outcome": "EXPIRED",
        "evidence": "actual-result",
    })
    response = live_api.execute(json.dumps({
        "state_ref": prepared["state_ref"],
        "profile": value,
        "confirmed_profile_sha256": digest(value),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
    }, separators=(",", ":")).encode())
    body = json.loads(response.body) if hasattr(response, "body") else response
    assert body["status"] == "EXECUTED"
    assert body["baseline_outcome"] == "EXPIRED"
    assert body["evidence"] == "actual-result"
    assert body["session"]["code"] == "EXPIRED"
    assert closed == []


def test_clean_test_load_expiry_is_not_retirement_uncertainty(
        client, tmp_path, monkeypatch):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    gate_value = gate(value)
    authority_value = authority(prepared, value)

    class ExpiredOwner:
        def finish(self):
            return {
                "state": "EXPIRED", "code": "EXPIRED", "retired": True,
                "cleanup_uncertain": False,
            }

        def close(self):
            return True

    monkeypatch.setattr(live_api.session.SessionOwner, "admit",
                        lambda *_args, **_kwargs: ExpiredOwner())
    monkeypatch.setattr(live_api.live, "run_vertical", lambda *_args, **_kwargs: {
        "baseline_outcome": "BASELINE_SUCCEEDED",
        "stages": [{"stage": "TEST_LOAD", "outcome": "EXPIRED"}],
        "evidence": "actual-test-load-expiry",
    })
    response = live_api.execute(json.dumps({
        "state_ref": prepared["state_ref"],
        "profile": value,
        "confirmed_profile_sha256": digest(value),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
    }, separators=(",", ":")).encode())
    body = json.loads(response.body) if hasattr(response, "body") else response
    assert body["status"] == "EXECUTED"
    assert body["session"]["code"] == "EXPIRED"
    assert body["evidence"] == "actual-test-load-expiry"


def test_terminal_live_outcome_requires_matching_durable_session_code(
        client, tmp_path, monkeypatch):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    }).json()
    gate_value = gate(value)
    authority_value = authority(prepared, value)

    class ContradictoryOwner:
        def finish(self):
            return {
                "state": "INCOMPLETE",
                "code": None,
                "retired": True,
                "cleanup_uncertain": False,
            }

        def close(self):
            return True

    monkeypatch.setattr(live_api.session.SessionOwner, "admit",
                        lambda *_args, **_kwargs: ContradictoryOwner())
    monkeypatch.setattr(live_api.live, "run_vertical", lambda *_args, **_kwargs: {
        "baseline_outcome": "EXPIRED",
    })
    response = live_api.execute(json.dumps({
        "state_ref": prepared["state_ref"],
        "profile": value,
        "confirmed_profile_sha256": digest(value),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
    }, separators=(",", ":")).encode())
    body = json.loads(response.body)
    assert response.status_code == 503
    assert body["code"] == "RETIREMENT_UNCERTAIN"


def test_admitted_live_route_performs_actual_owned_baseline_once(
        client, tmp_path, monkeypatch, baseline_server):
    monkeypatch.undo()
    accepted_times = []
    real_evaluate = live_gate.evaluate

    def evaluate_once(*args, **kwargs):
        accepted_times.append(kwargs.get("now_ms"))
        return real_evaluate(*args, **kwargs)

    monkeypatch.setattr(live_gate, "evaluate", evaluate_once)
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    prepared_response = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    })
    assert prepared_response.status_code == 200
    prepared = prepared_response.json()
    assert prepared["status"] == "PREPARED"
    state = root / prepared["state_ref"]
    assert state.samefile(prepared["state_directory"])
    assert state.stat().st_mode & 0o777 == 0o700

    gate_value = gate(value)
    authority_value = authority(prepared, value)
    envelope = {
        "state_ref": prepared["state_ref"],
        "profile": value,
        "gate": gate_value,
        "authority": authority_value,
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
        "test_load_plan": None,
        "verdict_plan": None,
    }
    bad = {
        **envelope,
        "instrument_acceptance": {
            "schema_version": 1,
            "kind": "NOT_AN_ACCEPTANCE",
        },
    }
    refused = client.post("/api/v1/live/validate", json=bad)
    assert refused.status_code == 422
    assert refused.json()["code"] == "INSTRUMENT_ACCEPTANCE_INVALID"
    assert list(state.iterdir()) == []

    validated = client.post("/api/v1/live/validate", json=envelope)
    assert validated.status_code == 200
    confirmation = client.post(
        f"/api/v1/operator-confirmations/{validated.json()['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    ).json()
    before_success = len(accepted_times)
    submitted = {**envelope, "confirmation_token": confirmation["confirmation_token"]}
    response = client.post("/api/v1/runs", json=submitted)
    assert response.status_code == 200
    result = response.json()
    assert result["status"] == "EXECUTED"
    assert result["session"]["state"] in {"COMPLETED", "INCOMPLETE"}
    assert result["session"]["code"] is None
    assert result["kind"] == "LIVE_VERTICAL_RESULT"
    assert result["baseline_outcome"] == "BASELINE_SUCCEEDED"
    assert result["test_load_generated"] == 0
    assert result["defense_verdict"] is None
    terminal = json.loads((state / "terminal.json").read_text())
    assert terminal["code"] is None
    assert BaselineHandler.seen == [("GET", "/baseline", "localhost")]
    assert len(accepted_times) == before_success + 2
    assert accepted_times[-2] is not None and accepted_times[-2] == accepted_times[-1]

    second = client.post("/api/v1/runs", json=submitted)
    assert second.status_code == 409
    assert second.json()["code"] == "OPERATOR_CONFIRMATION_INVALID"
    assert BaselineHandler.seen == [("GET", "/baseline", "localhost")]


def test_open_root_fstat_failure_closes_the_fd(tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    real_close = live_api.os.close
    closed = []

    def fail_fstat(_fd):
        raise OSError("fixture fstat failure")

    def track_close(fd):
        closed.append(fd)
        return real_close(fd)

    monkeypatch.setattr(live_api.os, "fstat", fail_fstat)
    monkeypatch.setattr(live_api.os, "close", track_close)
    with pytest.raises(DraftError, match="^LIVE_STATE_UNAVAILABLE$"):
        live_api._open_root()
    assert len(closed) == 1


def test_cleanup_reopen_failure_is_commit_uncertain(tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    real_open_root = live_api._open_root
    calls = 0

    def open_once():
        nonlocal calls
        calls += 1
        if calls == 2:
            raise DraftError("LIVE_STATE_UNAVAILABLE")
        return real_open_root()

    real_fsync = live_api.os.fsync
    sync_calls = 0

    def fail_first_fsync(fd):
        nonlocal sync_calls
        sync_calls += 1
        if sync_calls == 1:
            raise OSError("fixture fsync failure")
        return real_fsync(fd)

    monkeypatch.setattr(live_api, "_open_root", open_once)
    monkeypatch.setattr(live_api.os, "fsync", fail_first_fsync)
    value = live_profile(8080)
    with pytest.raises(DraftError, match="^LIVE_STATE_COMMIT_UNCERTAIN$"):
        live_api.preflight(json.dumps({
            "profile": value,
            "confirmed_profile_sha256": digest(value),
        }, separators=(",", ":")).encode())


def test_preflight_close_failure_cleans_unpublished_state_and_reports_uncertainty(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    real_close = live_api.os.close
    calls = 0

    def fail_once(fd):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OSError("fixture close failure")
        return real_close(fd)

    monkeypatch.setattr(live_api.os, "close", fail_once)
    response = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    })
    assert response.status_code == 503
    assert response.json()["code"] == "LIVE_STATE_COMMIT_UNCERTAIN"
    assert list(root.iterdir()) == []


def test_preflight_fsync_failure_removes_the_unpublished_state_directory(
        client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    real_fsync = live_api.os.fsync
    calls = 0

    def fail_once(fd):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OSError("fixture fsync failure")
        return real_fsync(fd)

    monkeypatch.setattr(live_api.os, "fsync", fail_once)
    response = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    })
    assert response.status_code == 503
    assert response.json()["code"] == "LIVE_STATE_UNAVAILABLE"
    assert list(root.iterdir()) == []


def test_live_preflight_rejects_an_unowned_state_root(client, tmp_path, monkeypatch):
    root = tmp_path / "live"
    root.mkdir(mode=0o755)
    monkeypatch.setenv("DDOSPECTOR_LIVE_OUTBOUND", "1")
    monkeypatch.setenv("DDOSPECTOR_LIVE_STATE_ROOT", str(root))
    value = live_profile(8080)
    response = client.post("/api/v1/live/preflight", json={
        "profile": value,
        "confirmed_profile_sha256": digest(value),
    })
    assert response.status_code == 503
    assert response.json()["code"] == "LIVE_STATE_UNAVAILABLE"
    assert os.listdir(root) == []


@pytest.mark.parametrize("field", ["st_dev", "st_ino"])
def test_preflight_retires_state_when_browser_cannot_represent_identity(
        client, tmp_path, monkeypatch, field):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    real_stat = live_api.os.stat

    def unsafe_stat(*args, **kwargs):
        value = real_stat(*args, **kwargs)
        fields = list(value)
        fields[2 if field == "st_dev" else 1] = live_api.MAX_BROWSER_INTEGER + 1
        return os.stat_result(fields)

    monkeypatch.setattr(live_api.os, "stat", unsafe_stat)
    response = client.post("/api/v1/live/preflight", json={"profile": live_profile(8080)})
    assert response.status_code == 503
    assert response.json()["code"] == "LIVE_STATE_IDENTITY_UNSAFE"
    assert list(root.iterdir()) == []


@pytest.mark.parametrize("path", ["prepared_count", "discard"])
def test_child_descriptor_close_failure_is_attempted_once(client, tmp_path, monkeypatch, path):
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(8080)
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    real_close = live_api.os.close
    attempted = []

    def fail_once(fd):
        attempted.append(fd)
        real_close(fd)
        if len(attempted) == 1:
            raise OSError("fixture post-close failure")

    monkeypatch.setattr(live_api.os, "close", fail_once)
    if path == "prepared_count":
        response = client.post("/api/v1/live/preflight", json={"profile": value})
    else:
        response = client.request(
            "DELETE",
            f"/api/v1/live/preflight/{prepared['state_ref']}",
            json={
                "state_ref": prepared["state_ref"],
                "st_dev": prepared["st_dev"],
                "st_ino": prepared["st_ino"],
            },
        )
    assert response.status_code == 503
    assert len(attempted) == 1 or len(attempted) == len(set(attempted))


@pytest.mark.parametrize("failure_site", ["admit", "run", "finish", "close"])
def test_unexpected_exception_after_live_confirmation_is_effect_unknown(
        client, tmp_path, monkeypatch, baseline_server, failure_site):
    monkeypatch.undo()
    root = tmp_path / "live"
    enable(monkeypatch, root)
    value = live_profile(baseline_server.server_address[1])
    prepared = client.post("/api/v1/live/preflight", json={"profile": value}).json()
    bundle = {
        "state_ref": prepared["state_ref"], "profile": value, "gate": gate(value),
        "authority": authority(prepared, value), "site_binding": dict(SITE),
        "policy": policy(), "instrument_acceptance": None,
        "test_load_plan": None, "verdict_plan": None,
    }
    validated = client.post("/api/v1/live/validate", json=bundle).json()
    receipt = client.post(
        f"/api/v1/operator-confirmations/{validated['validation_id']}",
        json={"confirmed": True, "confirmed_by": "operator"},
    ).json()

    class Owner:
        def finish(self):
            if failure_site == "finish":
                raise RuntimeError("fixture finish")
            return {"state": "INCOMPLETE", "code": None, "retired": True,
                    "cleanup_uncertain": False}

        def close(self):
            if failure_site == "close":
                raise RuntimeError("fixture close")
            return True

    def admit(*_args, before_claim=None, **_kwargs):
        assert before_claim is not None
        before_claim()
        if failure_site == "admit":
            raise RuntimeError("fixture admit")
        return Owner()

    monkeypatch.setattr(live_api.session.SessionOwner, "admit", admit)
    monkeypatch.setattr(
        live_api.live,
        "run_vertical",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("fixture run"))
        if failure_site in {"run", "close"}
        else {"baseline_outcome": "BASELINE_SUCCEEDED", "stages": []},
    )
    response = client.post("/api/v1/runs", json={
        **bundle, "confirmation_token": receipt["confirmation_token"],
    })
    assert response.status_code == 503
    assert response.json()["code"] == "LIVE_EFFECT_UNKNOWN"
