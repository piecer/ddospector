"""Opt-in A04: real Chromium reload against the local build and one owned PG per order."""

import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import psycopg
from offline_replay_probe import RUNS, binding
from phase1_probe import ROOT, h
from scenario_producer import canonical
from verify_handoff_ui import WEB, ready

from aiddos.runs.migrate import migrate
from tools.normal_wire import exact_equal, source_manifest
from tools.phase1_local import reserve_port
from tools.s02_web_probe import NativeChildren, durable, node_executable, owned_listener

PORT = 5175  # Already a permitted loopback test Origin. Never adopt a listener.


def sources():
    files = [
        WEB / "package.json", WEB / "package-lock.json", WEB / "playwright.runs.config.ts",
        WEB / "playwright.runs-replay.config.ts", WEB / "e2e/runs-replay.case.ts",
        ROOT / "tools/phase1_local.py",
        *(p for d in (WEB / "src", WEB / "dist") for p in d.rglob("*") if p.is_file()),
        *(ROOT / "tests/runs").glob("*.py"),
    ]
    return source_manifest(ROOT) | {
        str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files
    }


def check(output, db, version):
    def load(file):
        return json.loads((output / file).read_bytes())

    stats = load("results.json")["stats"]
    assert stats["expected"] == 1 and stats["skipped"] == stats["flaky"] == stats["unexpected"] == 0
    browser, seed = load("browser.json"), load("seed.json")
    assert browser["version"] == version and not browser["errors"]
    assert browser["order"] == seed["order"] and browser["source"] == seed["source"]
    assert output.name == f"{seed['order']}-{seed['source']}"
    assert not (output / "unexpected-post").exists()
    assert (output / "captured").is_file() and not (output / "redirect").exists()
    scenario = seed["scenario"]
    assert len(canonical(scenario)) == 8192
    request = load("request.body")
    raw = canonical(request)
    assert raw == (output / "request.body").read_bytes()
    key = request["request_id"]
    assert exact_equal(request, {
        "request_id": key, "mode": "OFFLINE", "scenario_id": scenario["id"],
        "scenario_version": 2, "scenario_digest": scenario["digest"],
    })
    receipt = {
        "schema_version": 1, "request": request,
        "request_digest": hashlib.sha256(raw).hexdigest(), "checkpoint": None,
    }
    assert (output / "receipt.json").read_bytes() == canonical(receipt)
    run_id, stored = binding(db, request, scenario)
    original = load("original.body")
    assert (output / "original.body").read_bytes() == canonical(original)
    assert original["run"]["id"] == run_id and original["run"]["request_id"] == key
    assert original["run"]["state"] == "QUEUED" and original["result"] is None
    assert canonical(original["snapshot"]) == stored[0][0][5]
    rows = [json.loads(line) for line in (output / "wire.jsonl").read_bytes().splitlines()]
    posts = [row for row in rows if row[0] == "POST"]
    lookups = [row for row in rows if row[1].startswith(RUNS + "/by-request/")]
    lookup = ["GET", RUNS + "/by-request/" + key, 404 if seed["order"] == "read-first" else 200]
    assert lookups == [lookup]
    if seed["order"] == "read-first":
        assert load("lookup.body")["code"] == "RUN_NOT_FOUND"
    else:
        assert (output / "lookup.body").read_bytes() == canonical(original)
    source_status = [row[2] for row in rows if row[:2] == ["GET", "/api/v1/scenarios"]]
    assert source_status == [200, 503 if seed["source"] == "corrupt" else 200]
    # Compare the server's response order separately from the browser's request order.
    sequence = [r for r in rows if r[1].startswith(RUNS) and r[:2] != ["GET", RUNS]]
    expected = [["POST", RUNS, 202]]
    wire = [lookup, expected[0]] if seed["order"] == "read-first" else [expected[0], lookup]
    if seed["order"] != "direct":
        expected.append(["POST", RUNS, 200])
        wire.extend([expected[1], ["GET", RUNS + "/" + run_id, 200]])
        receipt["checkpoint"] = {
            "source_revision": 2, "run": original["run"], "result_digest": None,
        }
        assert (output / "checkpoint.json").read_bytes() == canonical(receipt)
        assert (output / "detail.body").read_bytes() == canonical(original)
        assert (output / "replay.body").read_bytes() == canonical(original)
    assert posts == expected and browser["posts"] == [receipt["request_digest"]] * len(expected)
    assert sequence == wire
    registry = output / "state/draft.json.scenarios.json"
    if seed["source"] == "missing":
        assert not registry.exists()
    else:
        assert registry.read_bytes() == b"invalid registry"
    durable(output / "verified.json", {
        "sequence": browser["sequence"], "request": key, "run": run_id,
        "source_bytes": len(canonical(scenario)), "quota": stored[4][0][1:],
        "receipt_bytes": (output / "receipt.json").stat().st_size,
        "request_sha256": receipt["request_digest"], "response_order": sequence,
    })


@contextmanager
def listener_for(output):
    listener = reserve_port(PORT)
    try:
        with listener:
            yield listener
    finally:
        with reserve_port(PORT):
            durable(output / "released.json", {"port": PORT})


def exercise(output, owner, node, version, stopping):
    owner.bootstrap()
    owner.revalidate()
    migrated = asyncio.run(migrate(str(owner.socket)))
    assert migrated == "INSTALLED"
    env = h.child_environment(output) | {"TMPDIR": tempfile.gettempdir()}
    marker = str(uuid4())
    with listener_for(output) as listener:
        native = NativeChildren(output, env)
        try:
            fd = listener.fileno()
            api = native.launch("api", [
                sys.executable, "-m", "uvicorn", "replay_ui_server:factory", "--factory",
                "--fd", str(fd), "--workers", "1", "--no-proxy-headers", "--no-access-log",
            ], {
                "PYTHONPATH": os.pathsep.join(str(ROOT / p) for p in ("src", "tests/runs")),
                "DDOSPECTOR_RUN_DB_SOCKET": str(owner.socket),
                "DDOSPECTOR_UI_STATE_PATH": str(output / "state/draft.json"),
                "A04_OUTPUT": str(output), "A04_OWNER": marker,
            }, pass_fds=(fd,))
            inode = ready(native, api, PORT, "api.stderr", "Application startup complete.",
                          os.fstat(fd).st_ino)
            browser = native.launch("browser", [
                node, str(WEB / "node_modules/playwright/cli.js"), "test", "--config",
                str(WEB / "playwright.runs-replay.config.ts"),
            ], {
                "I3_WEB_ORIGIN": f"http://127.0.0.1:{PORT}", "I3_WEB_OUTPUT": str(output),
                "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / ".cache/ms-playwright"),
                "A04_OWNER": marker,
            })
            deadline = time.monotonic() + 50
            while browser.poll() is None:
                native.discover()
                if stopping() or time.monotonic() >= deadline:
                    raise TimeoutError("browser stopped or exceeded budget")
                assert api.poll() is None
                assert owned_listener(api.pid, PORT, native.known[api.pid]["start_ticks"], inode)
                time.sleep(0.1)
            assert browser.returncode == 0, f"inspect {output}/browser.stdout"
        finally:
            native.retire_all()
            assert native.clean
    assert api.returncode in (0, -signal.SIGTERM)
    assert all(not row["forced"] and row["absent"] for row in native.receipts)
    (drain,) = [
        json.loads(line) for line in (output / "api.stderr").read_bytes().splitlines()
        if b'"s02_api_drain"' in line
    ]
    assert drain["outcome"] == "CLEAN" and drain["retained_operations"] == 0
    owner.revalidate()
    with psycopg.connect(**h.connection_parameters(owner.socket), autocommit=True) as db:
        check(output, db, version)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    output = parser.parse_args().output
    if not __debug__ or Path.cwd() != ROOT or Path(sys.prefix) != ROOT / ".venv":
        raise RuntimeError("use this checkout's unoptimized .venv from its root")
    if not output.is_absolute() or output.resolve() != output or ROOT in output.parents:
        raise ValueError("new absolute output outside the checkout required")
    output.mkdir(mode=0o700)
    node = node_executable()
    manifest = json.loads((WEB / "node_modules/playwright-core/browsers.json").read_bytes())
    (version,) = [b["browserVersion"] for b in manifest["browsers"] if b["name"] == "chromium"]
    assert (WEB / "dist/index.html").is_file(), "run make build first"
    before = sources()
    durable(output / "source.json", before)
    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        stopping = True

    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, stop)
    for order in ("read-first", "commit-first", "direct"):
        for source in ("missing", "corrupt"):
            if stopping:
                raise KeyboardInterrupt
            case = output / f"{order}-{source}"
            case.mkdir(mode=0o700)
            with h.Harness(case) as owner:
                exercise(case, owner, node, version, lambda: stopping)
            last = json.loads(owner.journal.read_bytes().splitlines()[-1])
            assert last["event"] == "clean" and last["cid"] == owner.cid
            assert sources() == before
            print(case.name, "verified and retired", flush=True)
    if stopping:
        raise KeyboardInterrupt


if __name__ == "__main__":
    main()
