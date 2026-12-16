"""Opt-in normal-only ASGI/PG/worker capture; never updates repository fixtures.

Run from the checkout's Python environment with --output pointing to a NEW private
artifact directory. Requires the already-cached PostgreSQL image. No model/DUT,
network image pull, full W2 campaign, or automatic retry is admitted.
"""

import argparse
import hashlib
import json
import os
import re
import signal
import sys
import time
from pathlib import Path, PurePosixPath, PureWindowsPath
from urllib.parse import urlsplit
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

LEGACY = "tests/fixtures/runs/normal-wire.json"
LEGACY_SHA256 = "e3ee5b76d6a180d3a6d61462174c695989c444adc2f4bdb9c11a94d0aca47922"
SCHEMA_VERSION = 3
SCOPE = (
    "Current real private PostgreSQL/separate-worker ASGI HTTP capture; portable logical proof "
    "projection and 39 unchanged historical synthetic negatives. Not TCP/DUT/W2 acceptance."
)
PG_IMAGE = "postgres:16.6-alpine3.21"
PG_IMAGE_ID = "sha256:1d04b9ba1d4996401f2552b51beda8187f175c0645c091e4781134fc9c9a3eef"
FORBIDDEN_PORTABLE_KEYS = {
    "at_ns", "boot_id", "cid", "cwd", "daemon_root", "directory", "environment",
    "exe", "inode", "owner_process", "pid", "socket", "start_ticks",
}
FORBIDDEN_PORTABLE_TEXT = (
    "/home/", "/home1/", "/Users/", "/tmp/", "/usr/bin/", "/var/run/",
    ".hermes/", "ddospector-evidence",
)
SAFE_URL_SCHEMES = frozenset({"http", "https"})
CREDENTIAL_FRAGMENTS = (
    "apikey", "authorization", "bearer", "cookie", "credential", "password",
    "passwd", "privatekey", "secret", "webhook",
)
SUPPORT = (
    "pyproject.toml", "uv.lock", "tests/api/scenario_producer.py",
    "tests/runs/phase1_probe.py", "tools/s02_harness.py", "tools/s02_web_probe.py",
    "tools/normal_wire.py", "tools/normal_wire_observer/sitecustomize.py",
)
LABELS = ("list-0", "create-1", "detail-2", "events-3", "cancel-4", "events-5",
          "request-6", "list-7", "detail-8", "events-9", "detail-10", "events-11")
WORKERS = {"selected": 0, "repeat": 69, "previous-attempt": 69, "unresolved-lease": 69}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def require(condition):
    if not condition:
        raise ValueError("NORMAL_WIRE_EVIDENCE_INVALID")


def exact_equal(left, right):
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(
            exact_equal(left[key], right[key]) for key in left
        )
    if isinstance(left, list):
        return len(left) == len(right) and all(
            exact_equal(a, b) for a, b in zip(left, right, strict=True)
        )
    return left == right


def parse_json_exact(raw):
    def unique(pairs):
        value = {}
        for key, item in pairs:
            require(key not in value)
            value[key] = item
        return value
    def invalid_number(_value):
        raise ValueError("NORMAL_WIRE_EVIDENCE_INVALID")
    return json.loads(
        raw,
        object_pairs_hook=unique,
        parse_float=invalid_number,
        parse_constant=invalid_number,
    )


def load_fixture(path):
    return parse_json_exact(Path(path).read_text(encoding="utf-8"))


def credential_key(key):
    normalized = re.sub(r"[^a-z0-9]", "", key.lower())
    return (any(fragment in normalized for fragment in CREDENTIAL_FRAGMENTS)
            or normalized == "token" or normalized.endswith("token"))


def absolute_path(value):
    if PurePosixPath(value).is_absolute() or PureWindowsPath(value).is_absolute():
        return True
    for index, character in enumerate(value):
        previous = value[index - 1] if index else ""
        boundary = index == 0 or not (
            previous.isalnum() or previous in "._-/\\"
        )
        if not boundary:
            continue
        if character == "/":
            if previous == ":" and value[index:index + 2] == "//":
                scheme = re.search(r"([A-Za-z][A-Za-z0-9+.-]*):$", value[:index])
                if scheme is not None and scheme.group(1).lower() in SAFE_URL_SCHEMES:
                    candidate = value[scheme.start():].split()[0]
                    parsed = urlsplit(candidate)
                    if (not candidate.startswith(f"{parsed.scheme}:///")
                            and parsed.scheme.lower() in SAFE_URL_SCHEMES and parsed.hostname):
                        continue
            return True
        if character == "\\":
            return True
        if (character.isascii() and character.isalpha()
                and value[index + 1:index + 2] == ":"
                and value[index + 2:index + 3] in {"\\", "/"}):
            return True
    return False


def exact_uuid4(value):
    if type(value) is not str:
        return False
    try:
        parsed = UUID(value)
    except (TypeError, ValueError, AttributeError):
        return False
    return parsed.version == 4 and str(parsed) == value


def validate_run_ids(value):
    if isinstance(value, dict):
        if "run_id" in value:
            require(exact_uuid4(value["run_id"]))
        if isinstance(value.get("run"), dict) and "id" in value["run"]:
            require(exact_uuid4(value["run"]["id"]))
        if isinstance(value.get("items"), list):
            for item in value["items"]:
                if isinstance(item, dict) and "id" in item:
                    require(exact_uuid4(item["id"]))
        for item in value.values():
            validate_run_ids(item)
    elif isinstance(value, list):
        for item in value:
            validate_run_ids(item)


def source_manifest(root):
    paths = {str(p.relative_to(root)) for p in (root / "src").rglob("*")
             if p.is_file() and p.suffix in {".py", ".sql"}}
    paths.update(SUPPORT)
    return {name: sha((root / name).read_bytes()) for name in sorted(paths)}


def write_json(path, value):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False).encode("utf-8")


def projected_modules(observation):
    return {name: {"path": module["path"], "sha256": module["sha256"]}
            for name, module in sorted(observation["modules"].items())}


def require_portable(value):
    if isinstance(value, dict):
        require(not (set(value) & FORBIDDEN_PORTABLE_KEYS))
        require(all(type(key) is str and not credential_key(key) and not absolute_path(key)
                    for key in value))
        for key, item in value.items():
            require_portable(key)
            require_portable(item)
    elif isinstance(value, list):
        for item in value:
            require_portable(item)
    elif isinstance(value, str):
        if value.lstrip().startswith(("{", "[")):
            require_portable(parse_json_exact(value))
            return
        require(not any(fragment in value for fragment in FORBIDDEN_PORTABLE_TEXT))
        require(not absolute_path(value))


def project_proof(proof):
    """Publish logical capture claims without host paths or machine identities."""
    report = proof["report"]
    workers = {}
    for role in WORKERS:
        record = proof["workers"][role]
        workers[role] = {
            "command": ["python", "-m", "ddospector.runs.worker", "--run-id",
                        "report-run" if role in {"selected", "repeat"} else "independent-run"],
            "run_binding": "REPORT_RUN" if role in {"selected", "repeat"} else "OTHER_RUN",
            "code": record["code"],
            "timed_out": record["timed_out"],
            "absent": record["absent"],
            "modules": projected_modules(proof["origins"][role]),
        }
    events = proof["pg"]["journal"]
    registered = next(event for event in events if event["event"] == "registered")
    clean = events[-1]
    absence = next(event for event in events if event["event"] == "volume_absence_readback")
    return {
        "probe": {
            "command": ["python", "tests/runs/phase1_probe.py", "capture/handoff.json"],
            "exit": proof["probe_exit"],
            "retired": proof["probe_process"]["absent"],
            "modules": projected_modules(proof["origins"]["probe"]),
        },
        "workers": workers,
        "native": {
            "clean": proof["native"]["clean"],
            "processes": ["probe", *WORKERS],
            "distinct_processes": len({item["pid"] for item in proof["origins"].values()}),
            "remaining": proof["native"]["remaining"],
            "remaining_direct_children": proof["native"]["remaining_direct_children"],
            "signals": proof["native"]["signals"],
            "errors": proof["native"]["errors"],
            "pidfds_closed": proof["native"]["pidfds_closed"],
        },
        "postgres": {
            "state": proof["pg"]["state"],
            "backend": events[0]["backend_kind"],
            "image": PG_IMAGE,
            "image_id": registered["metadata"]["Image"],
            "container": "postgres",
            "volume": "postgres-data",
            "network_mode": registered["metadata"]["NetworkMode"],
            "port_bindings": registered["metadata"]["PortBindings"],
            "container_absent": any(event["event"] == "container_absent"
                                    and event["cid"] == clean["cid"] for event in events),
            "volume_absent": absence["code"] == 1 and not absence["timed_out"]
                             and absence["stdout"].strip() == "",
        },
        "report_run_binding": {
            "report_run_id": report["run_id"],
            "terminal_run_id": parse_json_exact(parse_json_exact(
                proof["artifacts"]["captured-wire.json"]["raw"])[10]["raw"])["run"]["id"],
        },
    }


def validate_fixture(root, value):
    """Validate the portable release projection against current producer sources."""
    require(set(value) == {"schema_version", "scope", "producer_source_sha256", "origin",
                           "proof", "cases"})
    require(type(value["schema_version"]) is int and value["schema_version"] == SCHEMA_VERSION)
    require(value["scope"] == SCOPE)
    source = source_manifest(root)
    require(exact_equal(value["producer_source_sha256"], source))
    legacy_bytes = (root / LEGACY).read_bytes()
    require(sha(legacy_bytes) == LEGACY_SHA256)
    legacy = parse_json_exact(legacy_bytes)
    require(exact_equal(value["origin"], {
        "transport": "IN_PROCESS_ASGI_HTTP",
        "legacy_sha256": LEGACY_SHA256,
        "probe": "tests/runs/phase1_probe.py",
        "proof": "PORTABLE_LOGICAL_PROJECTION",
    }))
    cases = value["cases"]
    require(type(cases) is list and len(cases) == 51
            and tuple(row["label"] for row in cases[:12]) == LABELS)
    for row in cases:
        require(set(row) == {"label", "raw", "sha256", "context", "expected", "provenance"})
        require(type(row["label"]) is str and type(row["raw"]) is str
                and type(row["sha256"]) is str and type(row["expected"]) is str
                and type(row["provenance"]) is str)
        require(row["sha256"] == sha(row["raw"].encode("utf-8")))
        parsed_row = parse_json_exact(row["raw"])
        require_portable(parsed_row)
        validate_run_ids(parsed_row)
    require(all(row["expected"] == "ACCEPT"
                and row["provenance"] == "RECORDED_ASGI_HTTP" for row in cases[:12]))
    negatives = [row for row in legacy["cases"]
                 if row["provenance"] == "SYNTHETIC_CONSUMER_NEGATIVE"]
    require(exact_equal(cases[12:], negatives))

    proof = value["proof"]
    require(set(proof) == {"projection", "raw_capture_sha256", "report", "artifacts"})
    require(type(proof["raw_capture_sha256"]) is str
            and len(proof["raw_capture_sha256"]) == 64
            and all(char in "0123456789abcdef" for char in proof["raw_capture_sha256"]))
    report = proof["report"]
    terminal = parse_json_exact(cases[10]["raw"])
    require(report["kind"] == "REAL_PRIVATE_PG_ASGI_HTTP_SEPARATE_ONESHOT_WORKER")
    require(report["state"] == "SUCCEEDED" and type(report["attempt"]) is int
            and report["attempt"] == 1)
    require(exact_uuid4(report["run_id"]) and exact_equal(report["run_id"], terminal["run"]["id"])
            and exact_equal(report["detail"], terminal))
    require(exact_equal(report["source"], {
        path: digest for path, digest in source.items()
        if path.startswith("src/") and path.endswith(".py")
    }))
    for key in ("other_run_untouched", "repeat_refused", "stored_result_matches_http"):
        require(report[key] is True)
    require(report["previous_attempt_refused"] == "VALID_SQL_SEEDED_REQUEUED_FIXTURE")
    require(report["unresolved_lease_refused"] == "REAL_CLAIM_WITHOUT_COMPUTATION")
    require(set(proof["artifacts"]) == {"captured-wire.json", "result.json"})
    for name, parsed in (("captured-wire.json", cases[:12]), ("result.json", report)):
        artifact = proof["artifacts"][name]
        require(set(artifact) == {"raw", "sha256"})
        require(sha(artifact["raw"].encode("utf-8")) == artifact["sha256"])
        require(exact_equal(parse_json_exact(artifact["raw"]), parsed))

    projection = proof["projection"]
    require(set(projection) == {"probe", "workers", "native", "postgres",
                                "report_run_binding"})
    probe = projection["probe"]
    require(set(probe) == {"command", "exit", "retired", "modules"})
    require(probe["command"] == ["python", "tests/runs/phase1_probe.py", "capture/handoff.json"])
    require(type(probe["exit"]) is int and probe["exit"] == 0
            and probe["retired"] is True)
    require(set(probe["modules"]) >= {"aiddos.api.app", "scenario_producer"})
    require(set(projection["workers"]) == set(WORKERS))
    for role, expected in WORKERS.items():
        worker = projection["workers"][role]
        require(set(worker) == {"command", "run_binding", "code", "timed_out", "absent",
                                "modules"})
        binding = "REPORT_RUN" if role in {"selected", "repeat"} else "OTHER_RUN"
        run_binding = "report-run" if binding == "REPORT_RUN" else "independent-run"
        require(worker["command"] == [
            "python", "-m", "ddospector.runs.worker", "--run-id", run_binding,
        ])
        require(worker["run_binding"] == binding and type(worker["code"]) is int
                and worker["code"] == expected)
        require(worker["timed_out"] is False and worker["absent"] is True)
        require(set(worker["modules"]) >= {"aiddos.runs.worker", "aiddos.runs.offline"})
    for modules in [probe["modules"],
                    *(worker["modules"] for worker in projection["workers"].values())]:
        for name, module in modules.items():
            require(set(module) == {"path", "sha256"})
            require(module["path"] in source and module["sha256"] == source[module["path"]])
            stem = "src/" + name.replace(".", "/")
            expected = {"tests/api/scenario_producer.py"} if name == "scenario_producer" else {
                stem + ".py", stem + "/__init__.py"}
            require(module["path"] in expected)
    require(exact_equal(projection["native"], {
        "clean": True, "processes": ["probe", *WORKERS], "distinct_processes": 5,
        "remaining": [], "remaining_direct_children": [], "signals": [], "errors": [],
        "pidfds_closed": True,
    }))
    require(exact_equal(projection["postgres"], {
        "state": "CLEAN", "backend": "docker", "image": PG_IMAGE, "image_id": PG_IMAGE_ID,
        "container": "postgres", "volume": "postgres-data", "network_mode": "none",
        "port_bindings": {}, "container_absent": True, "volume_absent": True,
    }))
    binding = projection["report_run_binding"]
    require(set(binding) == {"report_run_id", "terminal_run_id"})
    require(exact_uuid4(binding["report_run_id"])
            and exact_equal(binding["report_run_id"], binding["terminal_run_id"])
            and exact_equal(binding["report_run_id"], report["run_id"]))
    require_portable(value)
    return value


def assemble(root, captured, proof, source):
    """Validate complete same-invocation observations before publishing a corpus.

    Hashes bind retained observations, not authentication against malicious local
    writers. Synthetic unit controls cannot substitute for capture() execution.
    """
    require(exact_equal(source, source_manifest(root)))
    legacy_bytes = (root / LEGACY).read_bytes()
    require(sha(legacy_bytes) == LEGACY_SHA256)
    legacy = parse_json_exact(legacy_bytes)
    require(len(captured) == 12 and tuple(row["label"] for row in captured) == LABELS)
    for row in captured:
        require(set(row) == {"label", "raw", "sha256", "context", "expected", "provenance"})
        require(row["expected"] == "ACCEPT" and row["provenance"] == "RECORDED_ASGI_HTTP")
        require(row["sha256"] == sha(row["raw"].encode("utf-8")))
    require(set(proof) == {"probe_exit", "probe_process", "report", "workers", "worker_starts",
                           "origins", "native", "pg", "artifacts"})
    require(type(proof["probe_exit"]) is int and proof["probe_exit"] == 0)
    report = proof["report"]
    require(set(proof["artifacts"]) == {"captured-wire.json", "result.json"})
    for name, parsed in (("captured-wire.json", captured), ("result.json", report)):
        artifact = proof["artifacts"][name]
        require(set(artifact) == {"raw", "sha256"})
        require(type(artifact["raw"]) is str
                and sha(artifact["raw"].encode("utf-8")) == artifact["sha256"])
        require(exact_equal(parse_json_exact(artifact["raw"]), parsed))
    terminal = parse_json_exact(captured[10]["raw"])
    require(report["kind"] == "REAL_PRIVATE_PG_ASGI_HTTP_SEPARATE_ONESHOT_WORKER")
    require(report["state"] == "SUCCEEDED" and type(report["attempt"]) is int
            and report["attempt"] == 1)
    require(exact_uuid4(report["run_id"])
            and exact_equal(report["run_id"], terminal["run"]["id"])
            and exact_equal(report["detail"], terminal))
    for key in ("other_run_untouched", "repeat_refused", "stored_result_matches_http"):
        require(report[key] is True)
    require(report["previous_attempt_refused"] == "VALID_SQL_SEEDED_REQUEUED_FIXTURE")
    require(report["unresolved_lease_refused"] == "REAL_CLAIM_WITHOUT_COMPUTATION")
    require(exact_equal(report["source"], {
        p: h for p, h in source.items() if p.startswith("src/") and p.endswith(".py")
    }))
    require(set(proof["workers"]) == set(WORKERS))
    require(set(proof["worker_starts"]) == set(WORKERS))
    require(set(proof["origins"]) == {"probe", *WORKERS})
    native = proof["native"]
    require(set(native) == {"clean", "remaining", "identities", "origins", "signals",
                            "reaped_descendants", "remaining_direct_children", "errors",
                            "pidfds_closed"})
    require(exact_equal(native["errors"], [])
            and exact_equal(native["remaining_direct_children"], [])
            and exact_equal(native["signals"], []))
    require(native["pidfds_closed"] is True)
    process = proof["probe_process"]
    require(type(process["actual_exit"]) is int
            and exact_equal(process["actual_exit"], proof["probe_exit"])
            and process["forced"] is False)
    for key in ("log_pipes_closed", "reaped", "absent", "stdout_closed", "stderr_closed"):
        require(process[key] is True)
    probe_identity = proof["origins"]["probe"]["identity"]
    require(all(exact_equal(process[key], probe_identity[key])
                for key in ("pid", "start_ticks", "boot_id")))
    require(type(process["cwd"]) is str and exact_equal(process["cwd"], str(root))
            and type(process["argv"]) is list and len(process["argv"]) == 3
            and exact_equal(process["argv"][1], str(root / "tests/runs/phase1_probe.py")))
    for role, expected in WORKERS.items():
        record = proof["workers"][role]
        require(type(record["code"]) is int and record["code"] == expected)
        require(record["absent"] is True and record["timed_out"] is False)
        require(exact_equal(record["identity"]["pid"], proof["origins"][role]["pid"]))
        require(exact_equal(record["identity"], proof["origins"][role]["identity"]))
        start = proof["worker_starts"][role]
        require(set(start) == {"identity", "argv"}
                and exact_equal(start["identity"], record["identity"]))
        argv = start["argv"]
        require(len(argv) == 5 and argv[:4] == [process["argv"][0], "-m",
                                                "ddospector.runs.worker", "--run-id"])
        run_id = UUID(argv[4])
        require(run_id.version == 4 and str(run_id) == argv[4])
        require((exact_equal(argv[4], report["run_id"])) == (role in {"selected", "repeat"}))
    for role, observation in proof["origins"].items():
        require(type(observation["root"]) is str
                and exact_equal(observation["root"], str(root)))
        require(exact_equal(observation["identity"]["pid"], observation["pid"]))
        require(any(exact_equal(observation["identity"], item)
                    for item in proof["native"]["identities"]))
        execution = native["origins"][str(observation["pid"])]
        expected_argv = (process["argv"] if role == "probe"
                         else proof["worker_starts"][role]["argv"])
        require(exact_equal(execution["cwd"], str(root))
                and exact_equal(execution["argv"], expected_argv))
        modules = observation["modules"]
        required = {"aiddos.api.app", "scenario_producer"} if role == "probe" else {
            "aiddos.runs.worker", "aiddos.runs.offline"}
        require(required <= set(modules))
        for name, module in modules.items():
            require(module["path"] in source and module["sha256"] == source[module["path"]])
            stem = "src/" + name.replace(".", "/")
            expected = {"tests/api/scenario_producer.py"} if name == "scenario_producer" else {
                stem + ".py", stem + "/__init__.py"}
            require(module["path"] in expected)
    require(proof["native"]["clean"] is True
            and exact_equal(proof["native"]["remaining"], []))
    require(all(type(o["pid"]) is int for o in proof["origins"].values()))
    require(len({o["pid"] for o in proof["origins"].values()}) == 5)
    require(proof["pg"]["state"] == "CLEAN")
    events = proof["pg"]["journal"]
    require(events[0]["backend_kind"] == "docker")
    require(sum(e["event"] == "registered" for e in events) == 1)
    registered = next(e for e in events if e["event"] == "registered")
    clean = events[-1]
    require(clean["event"] == "clean" and exact_equal(clean["cid"], registered["cid"])
            and exact_equal(clean["volume"], registered["volume"]))
    require(exact_equal(registered["metadata"]["Image"], PG_IMAGE_ID)
            and exact_equal(registered["metadata"]["NetworkMode"], "none")
            and exact_equal(registered["metadata"]["PortBindings"], {}))
    require(any(e["event"] == "container_absent" and exact_equal(e["cid"], clean["cid"])
                for e in events))
    absence = [e for e in events if e["event"] == "volume_absence_readback"]
    require(len(absence) == 1)
    absence = absence[0]
    require(type(absence["code"]) is int and absence["code"] == 1
            and absence["timed_out"] is False
            and exact_equal(absence["volume"], clean["volume"])
            and absence["stdout"].strip() == "")
    require(absence["stderr"].strip() == "Error response from daemon: get "
            + clean["volume"]["Name"] + ": no such volume")
    negatives = [row for row in legacy["cases"]
                 if row["provenance"] == "SYNTHETIC_CONSUMER_NEGATIVE"]
    require(len(negatives) == 39)
    portable = {"projection": project_proof(proof),
                "raw_capture_sha256": sha(canonical(proof)),
                "report": report,
                "artifacts": proof["artifacts"]}
    value = {"schema_version": SCHEMA_VERSION,
            "scope": SCOPE,
            "producer_source_sha256": source,
            "origin": {"transport": "IN_PROCESS_ASGI_HTTP", "legacy_sha256": LEGACY_SHA256,
                       "probe": "tests/runs/phase1_probe.py",
                       "proof": "PORTABLE_LOGICAL_PROJECTION"},
            "proof": portable, "cases": captured + negatives}
    return validate_fixture(root, value)


def capture(output):
    from tools import s02_harness as h
    from tools.s02_web_probe import NativeChildren

    # mkdir is deliberately exclusive: no adoption, overwrite, retry or resume.
    require(output.is_absolute())
    output.mkdir(mode=0o700)
    source = source_manifest(ROOT)
    write_json(output / "source.json", source)
    env = h.child_environment(output)
    observer = ROOT / "tools/normal_wire_observer"
    env.update(PYTHONPATH=f"{observer}{os.pathsep}{ROOT / 'src'}",
               NORMAL_WIRE_ROOT=str(ROOT), NORMAL_WIRE_ORIGIN=str(output / "probe-origins.json"))
    received = []
    old = {sig: signal.signal(sig, lambda sig, frame: received.append(sig))
           for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
    native = None
    owner = None
    probe_exit = None
    try:
        native = NativeChildren(output, env)
        with h.Harness(output) as owner:
            try:
                require(not received)
                owner.bootstrap()
                require(not received and source_manifest(ROOT) == source)
                work = owner.directory / "phase1-normal"
                work.mkdir()
                handoff = {"root": str(ROOT), "socket": str(owner.socket), "output": str(work),
                           "owner": owner.owner_process, "observe_origins": True,
                           "source": {p: digest for p, digest in source.items()
                                      if p.startswith("src/") and p.endswith(".py")}}
                config = work / "handoff.json"
                write_json(config, handoff)
                deadline = time.monotonic() + 60
                probe = native.launch("probe", [sys.executable,
                    str(ROOT / "tests/runs/phase1_probe.py"), str(config)])
                while probe.poll() is None:
                    native.discover()
                    if received or time.monotonic() >= deadline:
                        raise RuntimeError("NORMAL_WIRE_CAPTURE_INTERRUPTED_OR_EXPIRED")
                    time.sleep(0.02)
                if received or time.monotonic() >= deadline:
                    raise RuntimeError("NORMAL_WIRE_CAPTURE_INTERRUPTED_OR_EXPIRED")
                probe_exit = probe.returncode
                require(probe_exit == 0 and not received)
            finally:
                # Includes probe workers in independent sessions, before PG retirement.
                native.retire_all()
                require(native.clean)
        require(owner.state == "CLEAN" and not received and source_manifest(ROOT) == source)
        def load(path):
            return json.loads(path.read_text())

        proof = {"probe_exit": probe_exit, "probe_process": load(output / "probe.native-end.json"),
                 "report": load(work / "result.json"),
                 "workers": {role: load(work / f"{role}-exit.json") for role in WORKERS},
                 "worker_starts": {role: load(work / f"{role}-started.json") for role in WORKERS},
                 "origins": {"probe": load(output / "probe-origins.json"),
                             **{role: load(work / f"{role}-origins.json") for role in WORKERS}},
                 "native": load(output / "native-retirement.json"),
                 "pg": {"state": owner.state, "journal": [json.loads(line) for line in
                         owner.journal.read_text().splitlines()]},
                 "artifacts": {name: {"raw": (work / name).read_bytes().decode("utf-8"),
                                      "sha256": sha((work / name).read_bytes())}
                               for name in ("captured-wire.json", "result.json")}}
        value = assemble(ROOT, load(work / "captured-wire.json"), proof, source)
        # Only this final, validated artifact is promotable; partial raw files remain evidence.
        final = output / "normal-wire-current.json"
        write_json(final, value)
        final.chmod(0o644)
        print(json.dumps({"status": "CAPTURED", "output": str(output), "cases": 51}))
    finally:
        try:
            if native is not None and not native.closed:
                native.retire_all()
        finally:
            for sig, handler in old.items():
                signal.signal(sig, handler)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--output", type=Path, required=True,
                        help="NEW absolute evidence directory")
    args = parser.parse_args(argv)
    capture(args.output)


if __name__ == "__main__":
    main()
