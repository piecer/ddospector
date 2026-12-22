"""Opt-in A04 reload and A18 supervised pipeline, one owned PG per case."""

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
from tools.normal_wire import exact_equal, parse_json_exact, sha, source_manifest
from tools.phase1_local import reserve_port
from tools.s02_web_probe import NativeChildren, durable, node_executable, owned_listener

PORT = 5175  # Already a permitted loopback test Origin. Never adopt a listener.
REPLAY = ("read-first", "commit-first", "direct")
NATIVE = ("normal", "cancel", "held")


def sources():
    files = [
        WEB / "index.html", WEB / "vite.config.ts", WEB / "package.json", WEB / "package-lock.json",
        WEB / "playwright.runs.config.ts",
        WEB / "playwright.runs-replay.config.ts", WEB / "e2e/runs-replay.case.ts",
        WEB / "e2e/runs-pipeline.ts", WEB / "e2e/fixtures/runs-recovery-storage.ts",
        WEB / "e2e/runs-pipeline.case.ts",
        ROOT / "tools/phase1_local.py",
        *(p for d in (WEB / "src", WEB / "dist") for p in d.rglob("*") if p.is_file()),
        *(ROOT / "tests/runs").glob("*.py"),
    ]
    return source_manifest(ROOT) | {
        str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files
    }


def check_binding(output, db, version, record="browser.json"):
    def load(file):
        return parse_json_exact((output / file).read_bytes())

    browser, seed = load(record), load("seed.json")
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
    http = [parse_json_exact(line) for line in (output / "http.jsonl").read_bytes().splitlines()]
    calls = [r for r in http if r[1] != RUNS + "?after=0&limit=20"]
    assert [r[:3] for r in calls] == wire and len(http) == len(calls) + 2
    for method, path, _, checksum, body in calls:
        original_bytes = "lookup.body" if path == lookup[1] else "original.body"
        assert sha((output / original_bytes).read_bytes()) == checksum
        assert body.encode() == (raw if method == "POST" else b"")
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
        "http": http, "http_count": len(http),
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


def exercise(output, owner, node, version, stopping, pipeline=False):
    from offline_pipeline import Pipeline

    owner.bootstrap()
    owner.revalidate()
    migrated = asyncio.run(migrate(str(owner.socket)))
    assert migrated == "INSTALLED"
    env = h.child_environment(output) | {"TMPDIR": tempfile.gettempdir()}
    marker = str(uuid4())
    order, _ = output.name.rsplit("-", 1)
    flags = {"A18_PIPELINE": "native" if order in NATIVE else "1"} if pipeline else {}
    chain = Pipeline(output, owner, version, check_binding) if pipeline else None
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
                **flags,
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
                **flags,
            })
            deadline = time.monotonic() + 50
            while browser.poll() is None:
                native.discover()
                if stopping() or time.monotonic() >= deadline:
                    raise TimeoutError("browser stopped or exceeded budget")
                assert api.poll() is None
                assert owned_listener(api.pid, PORT, native.known[api.pid]["start_ticks"], inode)
                if chain:
                    chain.advance(native, stopping)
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
    assert all(drain[k] == 0 for k in ("source_pending", "db_pending", "disposal_unconfirmed"))
    report = json.loads((output / "results.json").read_bytes())
    stats = report["stats"]
    assert stats["expected"] == 1 and stats["skipped"] == stats["flaky"] == stats["unexpected"] == 0
    assert not report["errors"]
    owner.revalidate()
    with psycopg.connect(**h.connection_parameters(owner.socket), autocommit=True) as db:
        if chain:
            chain.finish(db, report)
        else:
            check_binding(output, db, version)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--pipeline", action="store_true", help="opt into A18 supervised checks")
    args = parser.parse_args()
    output = args.output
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
    runs, requests, workers, containers = set(), set(), set(), set()
    for order in (NATIVE + REPLAY if args.pipeline else REPLAY):
        for source in ("missing", "corrupt"):
            if stopping:
                raise KeyboardInterrupt
            case = output / f"{order}-{source}"
            case.mkdir(mode=0o700)
            with h.Harness(case) as owner:
                exercise(case, owner, node, version, lambda: stopping, args.pipeline)
            last = json.loads(owner.journal.read_bytes().splitlines()[-1])
            assert last["event"] == "clean" and last["cid"] == owner.cid
            assert owner.cid not in containers
            containers.add(owner.cid)
            assert sources() == before
            if args.pipeline:
                if case.name == "normal-missing":
                    assets = parse_json_exact((case / "build.json").read_bytes())
                    assert "web/dist/index.html" in assets
                    assert any(k.endswith(".js") for k in assets)
                    assert assets == {k: v for k, v in before.items() if (
                        k == "web/dist/index.html" or k.startswith("web/dist/assets/")
                    )}
                record = parse_json_exact((case / "chain.json").read_bytes())
                if record["worker"] is not None:
                    assert record["worker"] not in workers
                    workers.add(record["worker"])
                listing = parse_json_exact((case / "sql-terminal/list").read_bytes())
                for run in listing["items"]:
                    assert run["id"] not in runs and run["request_id"] not in requests
                    runs.add(run["id"])
                    requests.add(run["request_id"])
            print(case.name, "verified and retired", flush=True)
    if stopping:
        raise KeyboardInterrupt
    if args.pipeline:
        assert len(runs) == len(requests) == 14 and len(workers) == 10 and len(containers) == 12
        durable(output / "summary.json", {"cases": len(containers), "runs": len(runs),
                                          "workers": len(workers), "requests": len(requests)})


if __name__ == "__main__":
    main()
