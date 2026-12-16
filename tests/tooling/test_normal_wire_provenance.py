"""Synthetic provenance-graph controls; none are actual PostgreSQL capture proof."""

import copy
import json
from pathlib import Path

import pytest

from tools import normal_wire as wire

ROOT = Path(__file__).resolve().parents[2]
FORBIDDEN_PORTABLE_KEYS = {
    "at_ns", "boot_id", "cid", "cwd", "daemon_root", "directory", "environment",
    "exe", "inode", "owner_process", "pid", "socket", "start_ticks",
}
FORBIDDEN_PORTABLE_TEXT = (
    "/home/", "/home1/", "/Users/", "/tmp/", "/usr/bin/", "/var/run/",
    ".hermes/", "ddospector-evidence",
)


def assert_portable(value):
    if isinstance(value, dict):
        assert not (set(value) & FORBIDDEN_PORTABLE_KEYS)
        for item in value.values():
            assert_portable(item)
    elif isinstance(value, list):
        for item in value:
            assert_portable(item)
    elif isinstance(value, str):
        assert not any(fragment in value for fragment in FORBIDDEN_PORTABLE_TEXT)


def synthetic_observations():
    source = wire.source_manifest(ROOT)
    legacy = json.loads((ROOT / wire.LEGACY).read_text())
    rows = [r for r in legacy["cases"] if r["provenance"] == "RECORDED_ASGI_HTTP"]
    detail = json.loads(rows[10]["raw"])
    origins, workers = {}, {}
    for index, role in enumerate(("probe", *wire.WORKERS), 1):
        modules = ({"aiddos.api.app": "src/aiddos/api/app.py",
                    "scenario_producer": "tests/api/scenario_producer.py"}
                   if role == "probe" else {
                       "aiddos.runs.worker": "src/aiddos/runs/worker.py",
                       "aiddos.runs.offline": "src/aiddos/runs/offline.py"})
        identity = {"pid": index, "start_ticks": str(index), "boot_id": "synthetic-boot"}
        origins[role] = {"root": str(ROOT), "pid": index, "identity": identity,
                         "modules": {name: {"path": p, "sha256": source[p]}
                                     for name, p in modules.items()}}
        if role != "probe":
            workers[role] = {"code": wire.WORKERS[role], "timed_out": False,
                             "absent": True, "identity": identity}
    volume = {"Name": "synthetic-volume"}
    proof = {"probe_exit": 0, "report": {
        "kind": "REAL_PRIVATE_PG_ASGI_HTTP_SEPARATE_ONESHOT_WORKER",
        "state": "SUCCEEDED", "attempt": 1, "run_id": detail["run"]["id"],
        "detail": detail, "other_run_untouched": True, "repeat_refused": True,
        "stored_result_matches_http": True,
        "previous_attempt_refused": "VALID_SQL_SEEDED_REQUEUED_FIXTURE",
        "unresolved_lease_refused": "REAL_CLAIM_WITHOUT_COMPUTATION",
        "source": {p: h for p, h in source.items() if p.startswith("src/") and p.endswith(".py")},
    }, "workers": workers, "origins": origins,
        "native": {"clean": True, "remaining": [],
                   "identities": [o["identity"] for o in origins.values()]},
        "pg": {"state": "CLEAN", "journal": [
            {"event": "initialized", "backend_kind": "docker"},
            {"event": "registered", "cid": "synthetic-container", "volume": volume,
             "metadata": {"Image": wire.PG_IMAGE_ID,
                          "NetworkMode": "none", "PortBindings": {}}},
            {"event": "container_absent", "cid": "synthetic-container"},
            {"event": "volume_absence_readback", "code": 1, "timed_out": False,
             "volume": volume},
            {"event": "clean", "cid": "synthetic-container", "volume": volume},
        ]}}
    proof["probe_process"] = {
        **origins["probe"]["identity"], "actual_exit": 0, "forced": False,
        "log_pipes_closed": True, "reaped": True, "absent": True,
        "stdout_closed": True, "stderr_closed": True, "cwd": str(ROOT),
        "argv": [str(ROOT / ".venv/bin/python"), str(ROOT / "tests/runs/phase1_probe.py"),
                 "/synthetic/handoff.json"],
    }
    proof["worker_starts"] = {}
    native_origins = {}
    for role, observation in origins.items():
        if role == "probe":
            argv = proof["probe_process"]["argv"]
        else:
            run_id = (detail["run"]["id"] if role in {"selected", "repeat"}
                      else "00000000-0000-4000-8000-000000000001")
            argv = [str(ROOT / ".venv/bin/python"), "-m", "ddospector.runs.worker",
                    "--run-id", run_id]
            proof["worker_starts"][role] = {"identity": observation["identity"], "argv": argv}
        native_origins[str(observation["pid"])] = {"cwd": str(ROOT), "argv": argv}
    proof["native"].update(origins=native_origins, errors=[], remaining_direct_children=[],
                           signals=[], reaped_descendants=[], pidfds_closed=True)
    absence = proof["pg"]["journal"][-2]
    absence.update(stdout="",
                   stderr="Error response from daemon: get synthetic-volume: no such volume")
    proof["artifacts"] = {}
    for name, value in (("captured-wire.json", rows), ("result.json", proof["report"])):
        raw = json.dumps(value, indent=2) + "\n"
        proof["artifacts"][name] = {"raw": raw, "sha256": wire.sha(raw.encode())}
    return rows, proof, source


def test_synthetic_assembly_preserves_all_historical_negative_bytes():
    rows, proof, source = synthetic_observations()
    before = copy.deepcopy((rows, proof, source))
    value = wire.assemble(ROOT, rows, proof, source)
    legacy = json.loads((ROOT / wire.LEGACY).read_text())
    assert value["cases"][:12] == rows
    assert value["cases"][12:] == [r for r in legacy["cases"]
                                    if r["provenance"] == "SYNTHETIC_CONSUMER_NEGATIVE"]
    assert value["schema_version"] == 3
    assert set(value["proof"]) == {"projection", "raw_capture_sha256", "report", "artifacts"}
    assert_portable(value)
    assert (rows, proof, source) == before


def test_portable_scope_is_an_exact_release_claim():
    rows, proof, source = synthetic_observations()
    value = wire.assemble(ROOT, rows, proof, source)
    value["scope"] = "FULL_DUT_W2_ACCEPTED"

    with pytest.raises(ValueError, match="NORMAL_WIRE_EVIDENCE_INVALID"):
        wire.validate_fixture(ROOT, value)


@pytest.mark.parametrize("fault", [
    "probe_failed", "report_incomplete", "foreign_report", "missing_worker",
    "selected_failed", "refusal_succeeded", "worker_live", "worker_timeout", "foreign_pid",
    "foreign_origin", "missing_module", "source_drift", "missing_source", "missing_sql",
    "capture_bytes", "capture_count", "capture_order", "native_dirty", "pg_dirty",
    "missing_cleanup", "foreign_cleanup", "missing_image_id", "wrong_image_id",
    "foreign_probe_identity", "foreign_worker_start",
    "missing_native_origins", "foreign_run_argv", "wrong_module_path", "native_errors",
    "false_volume_absence", "missing_raw_hashes", "raw_hash_drift", "raw_report_disagrees",
    "probe_exit_type_equivalence", "worker_identity_type_equivalence",
    "pg_identity_type_equivalence",
])
def test_synthetic_incomplete_or_foreign_proof_cannot_promote(fault):
    rows, proof, source = synthetic_observations()
    if fault == "probe_failed":
        proof["probe_exit"] = 1
    elif fault == "report_incomplete":
        proof["report"]["stored_result_matches_http"] = False
    elif fault == "foreign_report":
        proof["report"]["run_id"] = "foreign"
    elif fault == "missing_worker":
        del proof["workers"]["repeat"]
    elif fault == "selected_failed":
        proof["workers"]["selected"]["code"] = 69
    elif fault == "refusal_succeeded":
        proof["workers"]["repeat"]["code"] = 0
    elif fault == "worker_live":
        proof["workers"]["selected"]["absent"] = False
    elif fault == "worker_timeout":
        proof["workers"]["selected"]["timed_out"] = True
    elif fault == "foreign_pid":
        proof["origins"]["selected"]["pid"] = 99
    elif fault == "foreign_origin":
        proof["origins"]["selected"]["root"] = "/foreign"
    elif fault == "missing_module":
        del proof["origins"]["selected"]["modules"]["aiddos.runs.worker"]
    elif fault == "source_drift":
        source["src/aiddos/api/app.py"] = "0" * 64
    elif fault == "missing_source":
        del source["tests/api/scenario_producer.py"]
    elif fault == "missing_sql":
        del source[next(p for p in source if p.endswith(".sql"))]
    elif fault == "capture_bytes":
        rows[0]["raw"] += " "
    elif fault == "capture_count":
        rows.pop()
    elif fault == "capture_order":
        rows.reverse()
    elif fault == "native_dirty":
        proof["native"]["clean"] = False
    elif fault == "pg_dirty":
        proof["pg"]["state"] = "OWNED"
    elif fault == "missing_cleanup":
        proof["pg"]["journal"].pop()
    elif fault == "foreign_cleanup":
        proof["pg"]["journal"][-1]["cid"] = "foreign"
    elif fault == "missing_image_id":
        del proof["pg"]["journal"][1]["metadata"]["Image"]
    elif fault == "wrong_image_id":
        proof["pg"]["journal"][1]["metadata"]["Image"] = "sha256:" + "0" * 64
    elif fault == "foreign_probe_identity":
        proof["origins"]["probe"]["identity"] = {"pid": 99, "start_ticks": "99", "boot_id": "x"}
    elif fault == "foreign_worker_start":
        proof["origins"]["selected"]["identity"] = {
            **proof["origins"]["selected"]["identity"], "start_ticks": "foreign"}
    elif fault == "missing_native_origins":
        del proof["native"]["origins"]
    elif fault == "foreign_run_argv":
        pid = str(proof["workers"]["selected"]["identity"]["pid"])
        proof["native"]["origins"][pid]["argv"][-1] = "foreign-run"
    elif fault == "wrong_module_path":
        proof["origins"]["selected"]["modules"]["aiddos.runs.worker"] = {
            "path": "tools/normal_wire.py", "sha256": source["tools/normal_wire.py"]}
    elif fault == "native_errors":
        proof["native"]["errors"].append("retirement unconfirmed")
    elif fault == "false_volume_absence":
        proof["pg"]["journal"][-2]["stderr"] = "Cannot connect to Docker"
    elif fault == "missing_raw_hashes":
        del proof["artifacts"]
    elif fault == "raw_hash_drift":
        proof["artifacts"]["captured-wire.json"]["sha256"] = "0" * 64
    elif fault == "raw_report_disagrees":
        raw = "{}\n"
        proof["artifacts"]["result.json"] = {"raw": raw, "sha256": wire.sha(raw.encode())}
    elif fault == "probe_exit_type_equivalence":
        proof["probe_process"]["actual_exit"] = False
    elif fault == "worker_identity_type_equivalence":
        proof["workers"]["selected"]["identity"]["pid"] = float(
            proof["workers"]["selected"]["identity"]["pid"]
        )
    elif fault == "pg_identity_type_equivalence":
        proof["pg"]["journal"][1]["cid"] = 1
        proof["pg"]["journal"][2]["cid"] = True
        proof["pg"]["journal"][-1]["cid"] = 1.0
    with pytest.raises((ValueError, KeyError)):
        wire.assemble(ROOT, rows, proof, source)


def test_archived_actual_receipt_replays_without_reading_old_checkout():
    value = wire.load_fixture(ROOT / "tests/fixtures/runs/normal-wire-current.json")
    before = copy.deepcopy(value)
    assert wire.validate_fixture(ROOT, value)["cases"] == value["cases"]
    assert_portable(value)
    assert value == before


def test_archive_mapping_never_replaces_current_source_truth(monkeypatch):
    value = wire.load_fixture(ROOT / "tests/fixtures/runs/normal-wire-current.json")
    changed = wire.source_manifest(ROOT)
    changed["src/aiddos/api/app.py"] = "0" * 64
    monkeypatch.setattr(wire, "source_manifest", lambda _: changed)
    with pytest.raises(ValueError, match="NORMAL_WIRE_EVIDENCE_INVALID"):
        wire.validate_fixture(ROOT, value)


@pytest.mark.parametrize("fault", [
    "missing_worker", "wrong_module_path", "native_errors", "false_volume_absence",
    "missing_raw_hashes", "report_attempt_bool", "probe_exit_bool", "worker_code_float",
    "run_binding_numeric_equivalence", "raw_posix_path", "raw_posix_space_path",
    "raw_colon_posix_path", "raw_comma_posix_path", "raw_windows_path",
    "raw_file_url_path", "raw_malformed_http_url_path", "raw_paren_posix_path",
    "raw_windows_rooted_path",
    "raw_windows_unc_path", "raw_credential_key",
    "raw_camel_credential_key", "raw_dotted_credential_key", "raw_duplicate_key",
    "artifact_duplicate_key", "artifact_unicode_duplicate_key", "raw_non_uuid_run_id",
])
def test_review_mutations_of_actual_receipt_are_refused(fault, monkeypatch):
    value = wire.load_fixture(ROOT / "tests/fixtures/runs/normal-wire-current.json")
    monkeypatch.setattr(
        wire,
        "source_manifest",
        lambda _: dict(value["producer_source_sha256"]),
    )
    wire.validate_fixture(ROOT, value)
    proof = value["proof"]
    if fault == "missing_worker":
        del proof["projection"]["workers"]["selected"]
    elif fault == "wrong_module_path":
        proof["projection"]["workers"]["selected"]["modules"]["aiddos.runs.worker"] = {
            "path": "tools/normal_wire.py",
            "sha256": value["producer_source_sha256"]["tools/normal_wire.py"],
        }
    elif fault == "native_errors":
        proof["projection"]["native"]["errors"].append("retirement unconfirmed")
    elif fault == "false_volume_absence":
        proof["projection"]["postgres"]["volume_absent"] = False
    elif fault == "missing_raw_hashes":
        proof.pop("artifacts", None)
    elif fault == "report_attempt_bool":
        proof["report"]["attempt"] = True
    elif fault == "probe_exit_bool":
        proof["projection"]["probe"]["exit"] = False
    elif fault == "worker_code_float":
        proof["projection"]["workers"]["selected"]["code"] = 0.0
    elif fault == "run_binding_numeric_equivalence":
        terminal = json.loads(value["cases"][10]["raw"])
        terminal["run"]["id"] = True
        raw = json.dumps(terminal, separators=(",", ":"))
        value["cases"][10]["raw"] = raw
        value["cases"][10]["sha256"] = wire.sha(raw.encode())
        proof["report"]["run_id"] = 1
        proof["report"]["detail"] = terminal
        proof["projection"]["report_run_binding"] = {
            "report_run_id": 1.0,
            "terminal_run_id": True,
        }
        for name, parsed in (
                ("captured-wire.json", value["cases"][:12]),
                ("result.json", proof["report"]),
        ):
            artifact_raw = json.dumps(parsed, indent=2) + "\n"
            proof["artifacts"][name] = {
                "raw": artifact_raw,
                "sha256": wire.sha(artifact_raw.encode()),
            }
    elif fault in {"artifact_duplicate_key", "artifact_unicode_duplicate_key"}:
        duplicate = "kind" if fault == "artifact_duplicate_key" else "\\u006bind"
        original = proof["artifacts"]["result.json"]["raw"]
        raw = '{"' + duplicate + '":"PRIVATE_SENTINEL",' + original.lstrip()[1:]
        proof["artifacts"]["result.json"] = {
            "raw": raw,
            "sha256": wire.sha(raw.encode()),
        }
    elif fault == "raw_non_uuid_run_id":
        parsed = json.loads(value["cases"][1]["raw"])
        parsed["run"]["id"] = "not-a-uuid"
        raw = json.dumps(parsed, separators=(",", ":"))
        value["cases"][1]["raw"] = raw
        value["cases"][1]["sha256"] = wire.sha(raw.encode())
        artifact_raw = json.dumps(value["cases"][:12], indent=2) + "\n"
        proof["artifacts"]["captured-wire.json"] = {
            "raw": artifact_raw,
            "sha256": wire.sha(artifact_raw.encode()),
        }
    elif fault in {
        "raw_posix_path", "raw_posix_space_path", "raw_colon_posix_path",
        "raw_comma_posix_path", "raw_file_url_path", "raw_malformed_http_url_path",
        "raw_paren_posix_path",
        "raw_windows_path", "raw_windows_rooted_path",
        "raw_windows_unc_path", "raw_credential_key", "raw_camel_credential_key",
        "raw_dotted_credential_key", "raw_duplicate_key",
    }:
        parsed = json.loads(value["cases"][0]["raw"])
        if fault == "raw_posix_path":
            parsed["review_private_path"] = "/root"
        elif fault == "raw_posix_space_path":
            parsed["review_private_path"] = "/root/private receipt"
        elif fault == "raw_colon_posix_path":
            parsed["review_private_path"] = "label:/root/private"
        elif fault == "raw_comma_posix_path":
            parsed["review_private_path"] = "value,/root/private"
        elif fault == "raw_file_url_path":
            parsed["review_private_path"] = "file:///root/private"
        elif fault == "raw_malformed_http_url_path":
            parsed["review_private_path"] = "http:///root/private"
        elif fault == "raw_paren_posix_path":
            parsed["review_private_path"] = "note)/root/private"
        elif fault == "raw_windows_path":
            parsed["review_private_path"] = "C:\\Users\\operator\\receipt.json"
        elif fault == "raw_windows_rooted_path":
            parsed["review_private_path"] = "\\root\\private\\receipt.json"
        elif fault == "raw_windows_unc_path":
            parsed["review_private_path"] = "\\\\server\\share\\receipt.json"
        elif fault == "raw_credential_key":
            parsed["operator_secret"] = "PRIVATE_SENTINEL"
        elif fault == "raw_camel_credential_key":
            parsed["clientSecret"] = "PRIVATE_SENTINEL"
        elif fault == "raw_dotted_credential_key":
            parsed["private.key"] = "PRIVATE_SENTINEL"
        raw = (
            '{"review_private_path":"\\/root","review_private_path":"safe"}'
            if fault == "raw_duplicate_key"
            else json.dumps(parsed, separators=(",", ":"))
        )
        value["cases"][0]["raw"] = raw
        value["cases"][0]["sha256"] = wire.sha(raw.encode())
        artifact_raw = json.dumps(value["cases"][:12], indent=2) + "\n"
        proof["artifacts"]["captured-wire.json"] = {
            "raw": artifact_raw,
            "sha256": wire.sha(artifact_raw.encode()),
        }
    with pytest.raises((ValueError, KeyError)):
        wire.validate_fixture(ROOT, value)


@pytest.mark.parametrize("raw", ["NaN", "Infinity", "-Infinity", "1.0", "1e0"])
def test_exact_json_parser_rejects_non_portable_number_spellings(raw):
    with pytest.raises(ValueError):
        wire.parse_json_exact(raw)


def test_external_fixture_loader_rejects_duplicate_outer_keys(tmp_path):
    path = tmp_path / "fixture.json"
    path.write_text('{"proof":{"operator_secret":"PRIVATE_SENTINEL"},"proof":{}}')
    with pytest.raises(ValueError):
        wire.load_fixture(path)
