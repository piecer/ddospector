"""The vertical executes against the project-owned loopback fixture; refusals perform no I/O."""

import hashlib
import json
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from authority_support import arguments, document
from live_support import SITE, canonical, gate, instrument, policy, service_profile

from aiddos.lab import live, live_gate, session, test_load


class Fixture(BaseHTTPRequestHandler):
    behavior = None
    seen = []

    def do_GET(self):
        type(self).seen.append((self.command, self.path, self.headers.get("Host")))
        action = type(self).behavior
        if action["mode"] == "silent":
            time.sleep(action.get("hold", 4))
            return
        self.send_response(action["status"])
        body = action["body"]
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


@pytest.fixture
def fixture_server():
    @contextmanager
    def serve(behavior):
        Fixture.behavior = behavior
        Fixture.seen = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server, Fixture
        finally:
            server.shutdown()
            thread.join(timeout=5)
            server.server_close()
    return serve


def refuse(code, call):
    with pytest.raises(live.LiveError) as caught:
        call()
    assert caught.value.code == code
    assert caught.value.__cause__ is None
    return caught.value


def run(owner, raw, confirmation, *, gate_inputs, acceptance=None, policy_value=None,
        test_load_plan=None, verdict_plan=None):
    raw_gate, digest = gate_inputs
    return live.run_vertical(owner, raw_profile=raw, gate_raw=raw_gate,
                             confirmed_gate_sha256=digest, site_binding=dict(SITE),
                             policy=policy_value or policy(),
                             instrument_acceptance=acceptance,
                             test_load_plan=test_load_plan,
                             verdict_plan=verdict_plan)


def leaves(tmp_path):
    return sorted(p.name for p in tmp_path.iterdir())


def test_vertical_executes_one_real_request_and_reports_it(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok")
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        try:
            result = run(owner, raw, confirmation, gate_inputs=gate(
                owned_targets=["127.0.0.1"], approved_total_requests=3))
        finally:
            owner.close()
        stages = {s["stage"]: s["outcome"] for s in result["stages"]}
        assert stages == {"SENSOR_PREP": "INSTRUMENT_NOT_ACCEPTED",
                          "BASELINE": "BASELINE_SUCCEEDED",
                          "TEST_LOAD": "INSTRUMENT_NOT_ACCEPTED",
                          "COLLECTION": "NO_INGRESS_RECORDS",
                          "VERDICT": "UNKNOWN", "REPORT": "REPORTED"}
        assert handler.seen == [("GET", "/baseline", "localhost")]
        assert result["test_load_generated"] == 0
        assert result["defense_verdict"] is None
        assert result["verdict_authority"] == "OPERATOR_APPROVAL_REQUIRED"
        assert result["budget"]["spent"] == 1 and result["budget"]["remaining"] == 2
        verdict = [s for s in result["stages"] if s["stage"] == "VERDICT"][0]
        assert sorted(verdict["issues"]) == ["CAPTURE_COVERAGE_UNKNOWN", "NO_INGRESS_RECORDS"]
        assert verdict["missing_evidence"] == ["egress_pcap", "ingress_pcap"]
        measurement = json.loads((tmp_path / "baseline-attempt-1.json").read_bytes())
        assert measurement["outcome"] == "BASELINE_SUCCEEDED"
        assert measurement["body_sha256"] == hashlib.sha256(b"ok").hexdigest()
        result_record = json.loads((tmp_path / "baseline-result.json").read_bytes())
        assert result_record["measurement_source"] == "ACTUAL_RESPONSE_BYTES"
        assert result_record["scope"] == "BASELINE_ONLY"
        assert result_record["defense_verdict"] is None
        assert result_record["scenario_evaluation"] == "NOT_EVALUATED"
        report = json.loads((tmp_path / "live-stage-report.json").read_bytes())
        assert report["kind"] == "LIVE_STAGE_DECISION" and report["outcome"] == "REPORTED"
        assert (tmp_path / "live-claim.json").stat().st_mode & 0o777 == 0o600
        for name in leaves(tmp_path):
            assert (tmp_path / name).stat().st_mode & 0o777 == 0o600
        assert "live-permit-BASELINE.json" in leaves(tmp_path)
        assert "live-spend-BASELINE.json" in leaves(tmp_path)
        # Real bytes, no fabricated capture: the record set stayed empty.
        assert json.loads((tmp_path / "live-stage-collection.json").read_bytes())[
            "captured_records"] == 0
        assert result["baseline_outcome"] == "BASELINE_SUCCEEDED"


def test_refusal_before_any_socket(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok")
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        try:
            inputs = gate(owned_targets=["10.0.0.2"], approved_total_requests=3)
            refuse("LIVE_TARGET_NOT_OWNED",
                   lambda: run(owner, raw, confirmation, gate_inputs=inputs))
            assert handler.seen == []
            assert leaves(tmp_path) == ["baseline-claim.json"]
            missing = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
            refuse("GATE_NOT_CONFIRMED", lambda: live.run_vertical(
                owner, raw_profile=raw, gate_raw=missing[0],
                confirmed_gate_sha256=None, site_binding=dict(SITE), policy=policy()))
            assert handler.seen == []
            assert leaves(tmp_path) == ["baseline-claim.json"]
        finally:
            owner.close()


def test_second_vertical_against_the_same_root_is_refused(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok")
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        inputs = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
        try:
            first = run(owner, raw, confirmation, gate_inputs=inputs)
            assert first["stages"][1]["outcome"] == "BASELINE_SUCCEEDED"
            before = leaves(tmp_path)
            refuse("LIVE_ALREADY_ACTIVE", lambda: run(owner, raw, confirmation, gate_inputs=inputs))
            # A consumed claim and its stage records are never rewritten or repaired.
            assert leaves(tmp_path) == before
            assert handler.seen == [("GET", "/baseline", "localhost")]
            assert json.loads((tmp_path / "live-spend-BASELINE.json").read_bytes())["actual"] == 1
        finally:
            owner.close()


def test_failed_baseline_permits_zero_follow_on_load(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 500, "body": b"down"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok")
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        try:
            result = run(owner, raw, confirmation, gate_inputs=gate(
                owned_targets=["127.0.0.1"], approved_total_requests=3))
        finally:
            owner.close()
        stages = {s["stage"]: s["outcome"] for s in result["stages"]}
        assert stages["BASELINE"] == "BASELINE_STATUS_MISMATCH"
        assert stages["TEST_LOAD"] == "ZERO_FOLLOW_ON_LOAD"
        assert result["test_load_generated"] == 0
        assert stages["COLLECTION"] == "NOT_EXECUTED" and stages["VERDICT"] == "NOT_EXECUTED"
        assert handler.seen == [("GET", "/baseline", "localhost")]
        assert result["defense_verdict"] is None


def test_acceptance_alone_never_manufactures_traffic(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok")
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        try:
            result = run(owner, raw, confirmation,
                         gate_inputs=gate(owned_targets=["127.0.0.1"],
                                          approved_total_requests=3),
                         acceptance=instrument())
        finally:
            owner.close()
        stages = {s["stage"]: s["outcome"] for s in result["stages"]}
        assert stages["SENSOR_PREP"] == "INSTRUMENT_ACCEPTED"
        assert stages["TEST_LOAD"] == "TEST_LOAD_NOT_REQUESTED"
        assert result["test_load_generated"] == 0
        assert handler.seen == [("GET", "/baseline", "localhost")]
        # Acceptance is data supplied by the operator; it is not a budget credit.
        assert result["budget"]["spends"] == {"BASELINE": 1}


def test_confirmed_test_load_and_deterministic_verdict_use_actual_responses(
        fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(
            server.server_address[1], body=b"ok", max_attempts=3,
            overall_timeout_ms=10000,
        )
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        service_policy = dict(policy(), evidence_requirements=["service_probe"])
        try:
            result = run(
                owner,
                raw,
                confirmation,
                gate_inputs=gate(
                    owned_targets=["127.0.0.1"], approved_total_requests=3
                ),
                acceptance=instrument(),
                policy_value=service_policy,
                test_load_plan={
                    "schema_version": 1,
                    "kind": "TEST_LOAD_PLAN",
                    "requests": 2,
                    "interval_ms": 1000,
                },
                verdict_plan={
                    "schema_version": 1,
                    "kind": "DETERMINISTIC_VERDICT_PLAN",
                    "enabled": True,
                    "scope": "SERVICE_PROBE_ONLY",
                },
            )
        finally:
            owner.close()
        stages = {s["stage"]: s for s in result["stages"]}
        assert handler.seen == [
            ("GET", "/baseline", "localhost"),
            ("GET", "/baseline", "localhost"),
            ("GET", "/baseline", "localhost"),
        ]
        assert stages["TEST_LOAD"]["outcome"] == "TEST_LOAD_COMPLETED"
        assert stages["TEST_LOAD"]["load_generated"] == 2
        assert stages["COLLECTION"]["outcome"] == "SERVICE_PROBE_COLLECTED"
        assert stages["VERDICT"]["outcome"] == "SATISFIED"
        assert result["test_load_generated"] == 2
        assert result["defense_verdict"] == "SERVICE_PROBE_SATISFIED"
        assert result["verdict_authority"] == "DETERMINISTIC_RULE_ENGINE"
        assert result["budget"]["spent"] == 3
        assert result["budget"]["remaining"] == 0
        assert result["budget"]["spends"] == {"BASELINE": 1, "TEST_LOAD": 2}
        assert (tmp_path / "test-load-result.json").is_file()
        retained = json.loads((tmp_path / "test-load-result.json").read_bytes())
        assert retained["schema_version"] == 2
        assert stages["TEST_LOAD"]["test_load_result_sha256"] == hashlib.sha256(
            canonical(retained)
        ).hexdigest()


def test_test_load_never_reports_completed_after_terminal_session_failure(
        fixture_server, tmp_path, monkeypatch):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, _):
        raw, confirmation = service_profile(
            server.server_address[1], body=b"ok", max_attempts=1,
            overall_timeout_ms=10000,
        )
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        original = session.SessionOwner._attempt_check
        calls = {"value": 0}

        def expire_after_callback(current, permit):
            calls["value"] += 1
            if calls["value"] == 2:
                raise session.SessionError("EXPIRED")
            return original(current, permit)

        monkeypatch.setattr(session.SessionOwner, "_attempt_check", expire_after_callback)
        try:
            result = test_load.execute(owner, requests=1, interval_ms=1000)
        finally:
            owner.close()
        assert result["requests_executed"] == 1
        assert result["successful_requests"] == 1
        assert result["outcome"] == "EXPIRED"


def test_zero_request_test_load_does_not_mint_a_service_verdict(
        fixture_server, tmp_path, monkeypatch):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, _):
        raw, confirmation = service_profile(
            server.server_address[1], body=b"ok", max_attempts=2,
            overall_timeout_ms=10000,
        )
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        monkeypatch.setattr(test_load, "execute", lambda *_args, **_kwargs: {
            "schema_version": 2,
            "kind": "TEST_LOAD_RESULT",
            "outcome": "TEST_LOAD_WINDOW_EXHAUSTED",
            "requests_planned": 1,
            "requests_executed": 0,
            "successful_requests": 0,
            "interval_ms": 1000,
            "measurement_source": "NO_RESPONSE_OBSERVED",
        })
        try:
            result = run(
                owner,
                raw,
                confirmation,
                gate_inputs=gate(
                    owned_targets=["127.0.0.1"], approved_total_requests=2
                ),
                acceptance=instrument(),
                policy_value=dict(policy(), evidence_requirements=["service_probe"]),
                test_load_plan={
                    "schema_version": 1,
                    "kind": "TEST_LOAD_PLAN",
                    "requests": 1,
                    "interval_ms": 1000,
                },
                verdict_plan={
                    "schema_version": 1,
                    "kind": "DETERMINISTIC_VERDICT_PLAN",
                    "enabled": True,
                    "scope": "SERVICE_PROBE_ONLY",
                },
            )
        finally:
            owner.close()
        stages = {item["stage"]: item for item in result["stages"]}
        assert stages["COLLECTION"]["outcome"] == "NO_INGRESS_RECORDS"
        assert stages["VERDICT"]["outcome"] == "UNKNOWN"
        assert result["defense_verdict"] is None
        assert result["verdict_authority"] == "OPERATOR_APPROVAL_REQUIRED"


@pytest.mark.parametrize("terminal_outcome", [
    "TEST_LOAD_WINDOW_EXHAUSTED",
    "EXPIRED",
    "CANCELLED",
    "SESSION_CLOSED",
])
def test_partial_terminal_test_load_does_not_mint_a_service_verdict(
        fixture_server, tmp_path, monkeypatch, terminal_outcome):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, _):
        raw, confirmation = service_profile(
            server.server_address[1], body=b"ok", max_attempts=3,
            overall_timeout_ms=10000,
        )
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        monkeypatch.setattr(test_load, "execute", lambda *_args, **_kwargs: {
            "schema_version": 2,
            "kind": "TEST_LOAD_RESULT",
            "outcome": terminal_outcome,
            "requests_planned": 2,
            "requests_executed": 1,
            "successful_requests": 1,
            "interval_ms": 1000,
            "measurement_source": "ACTUAL_SERVICE_RESPONSE",
        })
        try:
            result = run(
                owner,
                raw,
                confirmation,
                gate_inputs=gate(
                    owned_targets=["127.0.0.1"], approved_total_requests=3
                ),
                acceptance=instrument(),
                policy_value=dict(policy(), evidence_requirements=["service_probe"]),
                test_load_plan={
                    "schema_version": 1,
                    "kind": "TEST_LOAD_PLAN",
                    "requests": 2,
                    "interval_ms": 1000,
                },
                verdict_plan={
                    "schema_version": 1,
                    "kind": "DETERMINISTIC_VERDICT_PLAN",
                    "enabled": True,
                    "scope": "SERVICE_PROBE_ONLY",
                },
            )
        finally:
            owner.close()
        stages = {item["stage"]: item for item in result["stages"]}
        assert stages["COLLECTION"]["coverage"] == "SERVICE_PROBE_PARTIAL"
        assert stages["VERDICT"]["outcome"] == "UNKNOWN"
        assert result["defense_verdict"] is None
        assert result["verdict_authority"] == "OPERATOR_APPROVAL_REQUIRED"


@pytest.mark.parametrize("policy_change", [
    {"profile_id": "k6-http"},
    {"ip_version": 6},
    {"protocol": "UDP"},
])
def test_service_probe_verdict_rejects_an_inapplicable_policy(policy_change):
    service_policy = dict(
        policy(),
        evidence_requirements=["service_probe"],
        **policy_change,
    )
    with pytest.raises(live.LiveError) as caught:
        live.validate_verdict_scope(
            {
                "schema_version": 1,
                "kind": "DETERMINISTIC_VERDICT_PLAN",
                "enabled": True,
                "scope": "SERVICE_PROBE_ONLY",
            },
            {
                "schema_version": 1,
                "kind": "TEST_LOAD_PLAN",
                "requests": 1,
                "interval_ms": 1000,
            },
            service_policy,
        )
    assert caught.value.code == "VERDICT_PLAN_INVALID"


def test_acceptance_mismatch_and_policy_shape_refusals(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok")
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        inputs = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
        accepted = live_gate.evaluate(inputs[0], confirmed_gate_sha256=inputs[1],
                                      profile_sha256=confirmation, site_binding=dict(SITE),
                                      target_ipv4="127.0.0.1")
        try:
            bad = canonical(dict(json.loads(instrument()), site=dict(SITE, site_id="other")))
            refuse("INSTRUMENT_ACCEPTANCE_MISMATCH",
                   lambda: live.parse_instrument_acceptance(bad, accepted_gate=accepted))
            refuse("INSTRUMENT_ACCEPTANCE_TOO_LARGE",
                   lambda: live.parse_instrument_acceptance(
                       b"x" * (live.MAX_INSTRUMENT_BYTES + 1), accepted_gate=accepted))
            future_now = accepted["decided_unix_ms"]
            refuse(
                "INSTRUMENT_ACCEPTANCE_INVALID",
                lambda: live.parse_instrument_acceptance(
                    instrument(accepted_unix_ms=future_now + 1),
                    accepted_gate=accepted,
                    now_ms=future_now,
                ),
            )
            for invalid_version in (True, 1.0):
                malformed = dict(json.loads(instrument()), schema_version=invalid_version)
                refuse(
                    "INSTRUMENT_ACCEPTANCE_INVALID",
                    lambda malformed=malformed: live.parse_instrument_acceptance(
                        canonical(malformed), accepted_gate=accepted
                    ),
                )
            incomplete = dict(policy())
            del incomplete["protocol"]
            refuse("POLICY_SHAPE_INVALID",
                   lambda: run(owner, raw, confirmation, gate_inputs=inputs,
                               policy_value=incomplete))
            assert handler.seen == []
            assert leaves(tmp_path) == ["baseline-claim.json"]
        finally:
            owner.close()


def test_fault_inside_one_attempt_is_terminal_and_settles_the_permit(fixture_server, tmp_path):
    with fixture_server({"mode": "silent", "hold": 4}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok",
                                            request_timeout_ms=2000, overall_timeout_ms=2000)
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        try:
            result = run(owner, raw, confirmation, gate_inputs=gate(
                owned_targets=["127.0.0.1"], approved_total_requests=3))
        finally:
            owner.close()
        stages = {s["stage"]: s["outcome"] for s in result["stages"]}
        assert stages["BASELINE"] == "EXPIRED"
        assert stages["TEST_LOAD"] == "ZERO_FOLLOW_ON_LOAD"
        assert result["test_load_generated"] == 0
        assert handler.seen == [("GET", "/baseline", "localhost")]
        attempt = json.loads((tmp_path / "baseline-attempt-1.json").read_bytes())
        assert attempt["socket_retired"] is True and attempt["outcome"] == "EXPIRED"
        # The permit's reservation is settled against what actually happened.
        assert result["budget"]["spent"] == 1 and result["budget"]["remaining"] == 2
        assert json.loads((tmp_path / "live-spend-BASELINE.json").read_bytes())["actual"] == 1
        assert json.loads((tmp_path / "baseline-result.json").read_bytes())[
            "measurement_source"] == "NO_RESPONSE_OBSERVED"


def test_stop_before_execution_leaves_no_load_and_no_attempt(fixture_server, tmp_path):
    with fixture_server({"mode": "plain", "status": 200, "body": b"ok"}) as (server, handler):
        raw, confirmation = service_profile(server.server_address[1], body=b"ok", max_attempts=3)
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path),
                                          **arguments(document(raw, str(tmp_path))))
        try:
            owner.request_stop()
            result = run(owner, raw, confirmation, gate_inputs=gate(
                owned_targets=["127.0.0.1"], approved_total_requests=3))
        finally:
            owner.close()
        stages = {s["stage"]: s["outcome"] for s in result["stages"]}
        assert stages["BASELINE"] == "CANCELLED"
        assert result["test_load_generated"] == 0
        assert handler.seen == []
        # The control request is honored before any socket; the permit settles unspent.
        assert result["budget"]["spends"] == {"BASELINE": 0}
        assert json.loads((tmp_path / "live-spend-BASELINE.json").read_bytes())["actual"] == 0
