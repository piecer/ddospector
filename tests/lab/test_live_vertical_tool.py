"""The operator entry point takes already-confirmed values; it cannot create one."""

import hashlib
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import time_ns

import pytest
from live_support import SITE, gate, policy, service_profile

from tools import live_vertical


def authority_for(root, budget):
    info = Path(root).stat(follow_symlinks=False)
    now = int(time_ns() // 1_000_000)
    value = dict(schema_version=1, scope="LOCAL_BASELINE_CALLBACK_ONLY",
                 profile_sha256=hashlib.sha256(json.dumps(
                     budget["profile"], sort_keys=True, separators=(",", ":"),
                     ensure_ascii=False).encode("utf-8")).hexdigest(),
                 site=dict(SITE),
                 owner=dict(state_directory=str(root), st_dev=info.st_dev, st_ino=info.st_ino),
                 not_before_unix_ms=now - 1000, expires_unix_ms=now + 240000,
                 budget=budget["profile"]["budget"])
    canonical = json.dumps(value, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=False).encode("utf-8")
    return canonical, hashlib.sha256(canonical).hexdigest()


def site_file(documents):
    return documents("site.json", json.dumps(dict(SITE)).encode("utf-8"))


@pytest.fixture
def documents(tmp_path):
    def write(name, raw):
        path = tmp_path / name
        path.write_bytes(raw)
        return str(path)
    return write


def test_confirmations_cannot_be_defaulted_by_the_tool(documents, tmp_path, capsys):
    raw, confirmation = service_profile(8080)
    root = tmp_path / "state"
    root.mkdir(mode=0o700)
    gate_raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
    authority_raw, authority_confirmation = authority_for(root, {"profile": json.loads(raw)})
    base = [
        "--profile", documents("profile.json", raw),
        "--gate", documents("gate.json", gate_raw),
        "--authority", documents("authority.json", authority_raw),
        "--state-directory", str(root),
        "--policy", documents("policy.json", json.dumps(policy()).encode("utf-8")),
        "--site-binding", site_file(documents),
        "--confirmed-profile-sha256", confirmation,
        "--confirmed-authority-sha256", authority_confirmation,
    ]
    # A missing confirmation is a usage error, never an implicit approval.
    with pytest.raises(SystemExit) as caught:
        live_vertical.main(base)
    assert caught.value.code == 2
    assert sorted(p.name for p in root.iterdir()) == []
    # A wrong confirmation is refused as a mismatch; the tool never adopts the digest it
    # computed from the file contents.
    assert live_vertical.main(base + ["--confirmed-gate-sha256", "a" * 64]) == 1
    assert json.loads(capsys.readouterr().out)["code"] == "GATE_CONFIRMATION_MISMATCH"
    assert sorted(p.name for p in root.iterdir()) == []
    assert digest != "a" * 64


def test_tool_refuses_an_unconfirmed_gate_without_touching_the_state_directory(documents, tmp_path):
    raw, confirmation = service_profile(8080)
    root = tmp_path / "state"
    root.mkdir(mode=0o700)
    gate_raw, _ = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
    authority_raw, authority_confirmation = authority_for(root, {"profile": json.loads(raw)})
    argv = [
        "--profile", documents("profile.json", raw),
        "--gate", documents("gate.json", gate_raw),
        "--authority", documents("authority.json", authority_raw),
        "--state-directory", str(root),
        "--policy", documents("policy.json", json.dumps(policy()).encode("utf-8")),
        "--site-binding", site_file(documents),
        "--confirmed-profile-sha256", confirmation,
        # A deliberately non-matching confirmation: the tool never copies the parsed digest.
        "--confirmed-gate-sha256", "a" * 64,
        "--confirmed-authority-sha256", authority_confirmation,
    ]
    assert live_vertical.main(argv) == 1
    assert sorted(p.name for p in root.iterdir()) == []


def test_tool_refuses_before_the_gate_when_a_document_is_missing(documents, tmp_path, capsys):
    raw, confirmation = service_profile(8080)
    root = tmp_path / "state"
    root.mkdir(mode=0o700)
    _, authority_confirmation = authority_for(root, {"profile": json.loads(raw)})
    argv = [
        "--profile", documents("profile.json", raw),
        "--gate", str(tmp_path / "absent-gate.json"),
        "--authority", documents("authority.json", b"{}"),
        "--state-directory", str(root),
        "--policy", documents("policy.json", json.dumps(policy()).encode("utf-8")),
        "--site-binding", site_file(documents),
        "--confirmed-profile-sha256", confirmation,
        "--confirmed-gate-sha256", "b" * 64,
        "--confirmed-authority-sha256", authority_confirmation,
    ]
    assert live_vertical.main(argv) == 1
    # The refusal names the document that could not be read, not a fallback code.
    assert json.loads(capsys.readouterr().out)["code"] == "GATE_PATH_IO_ERROR"
    assert sorted(p.name for p in root.iterdir()) == []


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, format, *args):
        pass


def test_tool_executes_only_for_a_confirmed_operator_decision(documents, tmp_path):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    try:
        raw, confirmation = service_profile(port, body=b"ok")
        root = tmp_path / "state"
        root.mkdir(mode=0o700)
        gate_raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
        authority_raw, authority_confirmation = authority_for(root, {"profile": json.loads(raw)})
        argv = [
            "--profile", documents("profile.json", raw),
            "--gate", documents("gate.json", gate_raw),
            "--authority", documents("authority.json", authority_raw),
            "--state-directory", str(root),
            "--policy", documents("policy.json", json.dumps(policy()).encode("utf-8")),
            "--site-binding", site_file(documents),
            "--confirmed-profile-sha256", confirmation,
            "--confirmed-gate-sha256", digest,
            "--confirmed-authority-sha256", authority_confirmation,
        ]
        assert live_vertical.main(argv) == 0
        leaves = sorted(p.name for p in root.iterdir())
        assert "live-claim.json" in leaves and "live-stage-report.json" in leaves
        stage = json.loads((root / "live-stage-baseline.json").read_bytes())
        assert stage["outcome"] == "BASELINE_SUCCEEDED"
        assert json.loads((root / "live-claim.json").read_bytes())["decision_ref"] == (
            "DEC-fixture-0001")
        assert json.loads((root / "live-stage-test_load.json").read_bytes())[
            "load_generated"] == 0
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()
