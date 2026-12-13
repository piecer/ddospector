"""Project-owned loopback execution; the observed response bytes are the only expectation."""

import hashlib
import json
import shutil
import socket
import ssl
import subprocess
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from authority_support import arguments, document

from aiddos.lab import baseline, profile, session
from tools import blockage


class Fixture(BaseHTTPRequestHandler):
    behavior = None
    seen = []

    def do_GET(self):
        type(self).seen.append((self.command, self.path, self.headers.get("Host")))
        action = type(self).behavior
        if action["mode"] == "silent":
            time.sleep(action.get("hold", 4))
            return
        if action["mode"] == "redirect":
            self.send_response(302)
            self.send_header("Location", "/moved")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(action["status"])
        for name, value in action.get("headers", {}).items():
            self.send_header(name, value)
        body = action["body"]
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


@contextmanager
def raw_response(response: bytes):
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)

    def serve():
        connection = None
        try:
            connection, _ = listener.accept()
            connection.recv(4096)
            connection.sendall(response)
        finally:
            if connection is not None:
                connection.close()
            listener.close()

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        yield listener.getsockname()[1]
    finally:
        listener.close()
        thread.join(timeout=5)


@pytest.fixture
def fixture_server():
    @contextmanager
    def serve(handler, behavior):
        handler.behavior = behavior
        handler.seen = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server, handler
        finally:
            server.shutdown()
            thread.join(timeout=5)
            server.server_close()
    return serve


def configured(port, *, scheme="http", ca_file=None, source_interface="lo", **budget):
    value = profile.template()
    value["target"].update(connect_ipv4="127.0.0.1", port=port, scheme=scheme,
                           http_host="localhost", path="/baseline", ca_file=ca_file)
    value["source"].update(bind_ipv4="127.0.0.1", interface=source_interface)
    value["expected"]["http_status"] = 200
    value["budget"].update(budget)
    raw = profile.canonical(value)
    return raw, hashlib.sha256(raw).hexdigest()


def admitted(tmp_path, port, *, scheme="http", ca_file=None, source_interface="lo", **budget):
    raw, confirmation = configured(
        port,
        scheme=scheme,
        ca_file=ca_file,
        source_interface=source_interface,
        **budget,
    )
    inputs = arguments(document(raw, tmp_path))
    return session.SessionOwner.admit(raw, confirmation, str(tmp_path), **inputs)


def observed(handler):
    return handler.seen


def body_of(handler):
    return handler.behavior["body"]


def test_malformed_or_ambiguous_http_framing_is_never_success(tmp_path):
    responses = [
        b"NOTHTTP 200 OK\r\nContent-Length: 2\r\n\r\nok",
        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\nok",
        b"HTTP/1.1 200 OK\r\nMalformed\r\nContent-Length: 2\r\n\r\nok",
        b"HTTP/1.1 200 OK\r\nX-Test: ok\x00bad\r\nContent-Length: 2\r\n\r\nok",
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding:\r\nContent-Length: 2\r\n\r\nok",
        b"HTTP/1.1 200 OK\r\nContent-Length: " + b"9" * 4301 + b"\r\n\r\n",
    ]
    for index, response in enumerate(responses):
        root = tmp_path / str(index)
        root.mkdir(mode=0o700)
        with raw_response(response) as port:
            owner = admitted(root, port)
            result = baseline.execute(owner)
        assert result["outcome"] in {
            "BASELINE_TRANSPORT_FAILED",
            "BASELINE_UNSUPPORTED_TRANSFER",
            "BASELINE_BODY_LIMIT",
        }


def test_duplicate_non_framing_headers_are_valid(tmp_path):
    response = (
        b"HTTP/1.1 200 OK\r\n"
        b"Set-Cookie: first=1\r\n"
        b"Set-Cookie: second=2\r\n"
        b"Content-Length: 2\r\n\r\nok"
    )
    with raw_response(response) as port:
        owner = admitted(tmp_path, port)
        result = baseline.execute(owner)
    assert result["outcome"] == "BASELINE_SUCCEEDED"
    assert result["attempts"][0]["response_body_bytes"] == 2


def test_content_length_succeeds_without_waiting_for_connection_eof(tmp_path, fixture_server):
    body = b"keep-alive-body"
    behavior = {"mode": "plain", "status": 200, "body": body}
    original = Fixture.protocol_version
    Fixture.protocol_version = "HTTP/1.1"
    try:
        with fixture_server(Fixture, behavior) as (server, _handler):
            owner = admitted(tmp_path, server.server_address[1])
            result = baseline.execute(owner)
    finally:
        Fixture.protocol_version = original
    assert result["outcome"] == "BASELINE_SUCCEEDED"
    assert result["attempts"][0]["response_body_bytes"] == len(body)


def test_source_interface_binding_is_required_before_connect(tmp_path, fixture_server):
    behavior = {"mode": "plain", "status": 200, "body": b"not-reached"}
    with fixture_server(Fixture, behavior) as (server, handler):
        owner = admitted(
            tmp_path,
            server.server_address[1],
            source_interface="interface-does-not-exist",
        )
        result = baseline.execute(owner)
    assert result["outcome"] == "BASELINE_SOURCE_BIND_FAILED"
    assert observed(handler) == []


def test_real_loopback_get_is_executed_and_measured(tmp_path, fixture_server):
    body = b"baseline-ok\n"
    behavior = {"mode": "plain", "status": 200, "body": body}
    with fixture_server(Fixture, behavior) as (server, handler):
        owner = admitted(tmp_path, server.server_address[1])
        result = baseline.execute(owner)

    assert observed(handler) == [("GET", "/baseline", "localhost")]
    attempt = result["attempts"][0]
    assert attempt["outcome"] == "BASELINE_SUCCEEDED"
    assert attempt["http_status"] == 200
    assert attempt["response_body_bytes"] == len(body)
    assert attempt["body_sha256"] == hashlib.sha256(body).hexdigest()
    assert attempt["response_header_bytes"] > 0
    assert attempt["response_header_bytes"] <= baseline.MAX_HEADER_BYTES
    assert attempt["elapsed_ms"] >= 0
    assert attempt["tls_verified"] is False
    assert attempt["socket_retired"] is True
    assert result["outcome"] == "BASELINE_SUCCEEDED"
    assert result["measurement_source"] == "ACTUAL_RESPONSE_BYTES"
    assert result["defense_verdict"] is None and result["scenario_evaluation"] == "NOT_EVALUATED"
    assert (tmp_path / "baseline-result.json").read_bytes() == profile.canonical(result) + b"\n"
    assert result["scope"] == "BASELINE_ONLY"


def test_declared_digest_mismatch_is_not_success(tmp_path, fixture_server):
    body = b"baseline-ok\n"
    behavior = {"mode": "plain", "status": 200, "body": body}
    with fixture_server(Fixture, behavior) as (server, handler):
        raw, confirmation = configured(server.server_address[1])
        raw_value = json.loads(raw)
        raw_value["expected"]["body_sha256"] = hashlib.sha256(b"different").hexdigest()
        raw = profile.canonical(raw_value)
        confirmation = hashlib.sha256(raw).hexdigest()
        inputs = arguments(document(raw, tmp_path))
        owner = session.SessionOwner.admit(raw, confirmation, str(tmp_path), **inputs)
        result = baseline.execute(owner)

    assert result["outcome"] == "BASELINE_BODY_DIGEST_MISMATCH"
    assert result["attempts"][0]["body_sha256"] == hashlib.sha256(body).hexdigest()
    assert observed(handler)


def test_status_mismatch_and_redirect_are_never_success(tmp_path, fixture_server):
    behavior = {"mode": "plain", "status": 503, "body": b"x"}
    with fixture_server(Fixture, behavior) as (server, handler):
        owner = admitted(tmp_path, server.server_address[1])
        result = baseline.execute(owner)
        assert result["outcome"] == "BASELINE_STATUS_MISMATCH"

    redirect = type("Redirect", (Fixture,), {"behavior": {"mode": "redirect"}, "seen": []})
    with fixture_server(redirect, redirect.behavior) as (server, handler):
        second = tmp_path / "second"
        second.mkdir(mode=0o700)
        owner = admitted(second, server.server_address[1])
        result = baseline.execute(owner)
        # Exactly one request: the Location target is never followed.
        assert len(observed(handler)) == 1
        assert result["outcome"] == "BASELINE_REDIRECT_NOT_ACCEPTABLE"
        assert result["attempts"][0]["redirect_observed"] is True
        assert result["attempts"][0]["http_status"] == 302


def test_header_and_body_caps_are_enforced_while_reading(tmp_path, fixture_server):
    wide = {"mode": "plain", "status": 200, "body": b"ok",
           "headers": {"X-Pad": "p" * (baseline.MAX_HEADER_BYTES + 64)}}
    with fixture_server(Fixture, wide) as (server, handler):
        owner = admitted(tmp_path, server.server_address[1])
        result = baseline.execute(owner)
        assert result["outcome"] == "BASELINE_HEADER_LIMIT"
        # The reader stops at the cap plus one byte instead of silently truncating.
        assert result["attempts"][0]["response_header_bytes"] == baseline.MAX_HEADER_BYTES + 1
        assert result["attempts"][0]["body_sha256"] is None

    over = {"mode": "plain", "status": 200, "body": b"b" * (baseline.MAX_BODY_BYTES + 8)}
    with fixture_server(Fixture, over) as (server, handler):
        second = tmp_path / "body"
        second.mkdir(mode=0o700)
        owner = admitted(second, server.server_address[1])
        result = baseline.execute(owner)
        assert result["outcome"] == "BASELINE_BODY_LIMIT"
        assert result["attempts"][0]["response_body_bytes"] == 0
        assert result["attempts"][0]["body_sha256"] is None


def test_deadline_and_transport_faults_are_bounded_and_retained(tmp_path, fixture_server):
    with fixture_server(Fixture, {"mode": "silent", "hold": 6}) as (server, handler):
        owner = admitted(tmp_path, server.server_address[1], request_timeout_ms=250)
        started = time.monotonic()
        result = baseline.execute(owner)
        elapsed = time.monotonic() - started
        assert result["outcome"] == "EXPIRED"
        assert elapsed < 3.0
        assert result["measurement_source"] == "NO_RESPONSE_OBSERVED"
        assert result["attempts"][0]["http_status"] is None
        assert result["attempts"][0]["socket_retired"] is True

    closed = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    closed.bind(("127.0.0.1", 0))
    port = closed.getsockname()[1]
    closed.close()
    with fixture_server(Fixture, {"mode": "plain", "status": 200, "body": b"x"}) as (_, handler):
        refused = tmp_path / "refused"
        refused.mkdir(mode=0o700)
        owner = admitted(refused, port)
        result = baseline.execute(owner)
        assert result["outcome"] == "BASELINE_TRANSPORT_FAILED"
        assert handler.seen == []


def test_tls_verification_is_required_and_never_falls_back(tmp_path, fixture_server):
    if shutil.which("openssl") is None:
        pytest.skip(blockage.reason("openssl certificate fixture"))
    key, cert = tmp_path / "key.pem", tmp_path / "cert.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(key),
                    "-out", str(cert), "-days", "1", "-nodes", "-subj", "/CN=localhost"],
                   check=True, capture_output=True)
    # A second, unrelated self-signed certificate stands in for the trust anchor, so the
    # presented chain is genuinely unverifiable rather than self-trusting.
    other_key, other_cert = tmp_path / "other-key.pem", tmp_path / "other-cert.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(other_key),
                    "-out", str(other_cert), "-days", "1", "-nodes", "-subj", "/CN=other"],
                   check=True, capture_output=True)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(str(cert), str(key))
    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    Fixture.behavior = {"mode": "plain", "status": 200, "body": b"ok"}
    Fixture.seen = []
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]

    # The untrusted chain fails closed; no unverified context is ever constructed.
    contexts = []
    original = baseline.tls_context
    def observed_context(ca_file):
        value = original(ca_file)
        contexts.append(value)
        return value
    baseline.tls_context = observed_context
    try:
        owner = admitted(tmp_path, port, scheme="https", ca_file=str(tmp_path / "missing-ca.pem"))
        result = baseline.execute(owner)
        assert result["outcome"] == "BASELINE_CA_UNAVAILABLE"

        tls = tmp_path / "tls"
        tls.mkdir(mode=0o700)
        owner = admitted(tls, port, scheme="https", ca_file=str(other_cert))
        result = baseline.execute(owner)
        assert result["outcome"] == "BASELINE_TLS_VERIFICATION_FAILED"
        assert contexts and all(c.check_hostname and c.verify_mode == ssl.CERT_REQUIRED
                                for c in contexts)
    finally:
        baseline.tls_context = original
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def test_retry_interval_never_waits_past_the_session_deadline(tmp_path, fixture_server):
    behavior = {"mode": "plain", "status": 503, "body": b"x"}
    with fixture_server(Fixture, behavior) as (server, handler):
        owner = admitted(
            tmp_path,
            server.server_address[1],
            max_attempts=2,
            min_interval_ms=1000,
            request_timeout_ms=1000,
            overall_timeout_ms=1000,
        )
        started = time.monotonic()
        result = baseline.execute(owner, attempts=2)
        elapsed = time.monotonic() - started
        settlement = owner.finish()
    assert result["outcome"] == "BASELINE_STATUS_MISMATCH"
    assert result["attempts_executed"] == 1
    assert len(observed(handler)) == 1
    assert elapsed < 1
    assert settlement["state"] == "INCOMPLETE" and settlement["code"] is None


def test_socket_close_uncertainty_is_not_recorded_as_retired(
        tmp_path, fixture_server, monkeypatch):
    behavior = {"mode": "plain", "status": 200, "body": b"baseline-ok\n"}
    original = socket.socket

    class CloseUncertain:
        def __init__(self, *args, **kwargs):
            self._inner = original(*args, **kwargs)

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def close(self):
            try:
                peer_port = self._inner.getpeername()[1]
            except OSError:
                peer_port = None
            self._inner.close()
            if peer_port == target_port:
                raise OSError("close status unavailable")

    with fixture_server(Fixture, behavior) as (server, _handler):
        target_port = server.server_address[1]
        owner = admitted(tmp_path, server.server_address[1])
        monkeypatch.setattr(baseline.socket, "socket", CloseUncertain)
        result = baseline.execute(owner)
    assert result["outcome"] == "BASELINE_TRANSPORT_FAILED"
    assert result["attempts"][0]["socket_retired"] is False
    assert json.loads((tmp_path / "baseline-attempt-1.json").read_text())[
        "socket_retired"
    ] is False


def test_budget_and_rate_limits_are_executed_not_configured(tmp_path, fixture_server):
    behavior = {"mode": "plain", "status": 503, "body": b"x"}
    with fixture_server(Fixture, behavior) as (server, handler):
        owner = admitted(tmp_path, server.server_address[1], max_attempts=2, min_interval_ms=1000)
        # The caller asks for three attempts; the budget gate actually grants only two.
        result = baseline.execute(owner, attempts=3)
        assert result["outcome"] == "BUDGET_EXHAUSTED"
        assert result["attempts_executed"] == 2 and len(result["attempts"]) == 2
        assert len(observed(handler)) == 2
        # min_interval_ms is real elapsed time between attempt entries, not a configured value.
        assert result["rate_gate_observed_ms"] >= 1000
        # The gate refuses without adopting a session code; the refusal is the result.
        assert owner.snapshot()["attempts_admitted"] == 2


def test_records_are_closed_exact_and_never_reused(tmp_path, fixture_server):
    behavior = {"mode": "plain", "status": 200, "body": b"ok"}
    with fixture_server(Fixture, behavior) as (server, handler):
        owner = admitted(tmp_path, server.server_address[1])
        result = baseline.execute(owner)

    attempt_keys = {"schema_version", "kind", "authority_sha256", "profile_sha256", "attempt",
                    "outcome", "target_sha256", "request_line_sha256", "http_status",
                    "response_header_bytes", "response_body_bytes", "body_sha256", "elapsed_ms",
                    "tls_verified", "redirect_observed", "socket_retired"}
    leaf = tmp_path / "baseline-attempt-1.json"
    assert set(result) == {"schema_version", "kind", "authority_sha256", "profile_sha256",
                           "scope", "outcome", "attempts_executed", "attempts_recorded",
                           "defense_verdict", "scenario_evaluation", "attempts",
                           "measurement_source", "rate_gate_observed_ms"}
    assert set(result["attempts"][0]) == attempt_keys
    stored = json.loads(leaf.read_bytes().decode("utf-8"))
    assert stored == result["attempts"][0]
    assert leaf.read_bytes() == profile.canonical(stored) + b"\n"
    assert leaf.stat().st_mode & 0o777 == 0o600
    # Recorded bytes never carry the literal host, path or query.
    text = leaf.read_text() + (tmp_path / "baseline-result.json").read_text()
    assert "/baseline" not in text and "localhost" not in text
    with pytest.raises(baseline.BaselineError) as caught:
        baseline.execute(owner)
    assert caught.value.code == "BASELINE_ALREADY_EXECUTED"
    assert (tmp_path / "baseline-attempt-2.json").exists() is False
