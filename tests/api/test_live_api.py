"""HTTP adapter for the operator-gated LIVE baseline vertical."""

import hashlib
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from time import time_ns
from uuid import uuid4

import pytest

from aiddos.api import live_api
from aiddos.api.errors import DraftError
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
    response = client.post("/api/v1/runs", json={
        "state_ref": prepared["state_ref"],
        "profile": second,
        "confirmed_profile_sha256": digest(second),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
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
        "confirmed_profile_sha256": digest(value),
        "gate": gate_value,
        "confirmed_gate_sha256": digest(gate_value),
        "authority": authority_value,
        "confirmed_authority_sha256": digest(authority_value),
        "site_binding": dict(SITE),
        "policy": policy(),
        "instrument_acceptance": None,
    }
    bad = {
        **envelope,
        "instrument_acceptance": {
            "schema_version": 1,
            "kind": "NOT_AN_ACCEPTANCE",
        },
    }
    refused = client.post("/api/v1/runs", json=bad)
    assert refused.status_code == 422
    assert refused.json()["code"] == "INSTRUMENT_ACCEPTANCE_INVALID"
    assert list(state.iterdir()) == []

    before_success = len(accepted_times)
    response = client.post("/api/v1/runs", json=envelope)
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

    second = client.post("/api/v1/runs", json=envelope)
    assert second.status_code == 409
    assert second.json()["code"] in {"SESSION_ALREADY_USED", "LIVE_ALREADY_EXECUTED"}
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
