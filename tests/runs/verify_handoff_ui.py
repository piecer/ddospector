"""Opt-in OFFLINE handoff observation on new owned resources. Not a deployment."""

import argparse
import hashlib
import json
import os
import signal
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

import httpx2
import psycopg
from operator_handoff_probe import RUNS, observe, snapshot
from phase1_probe import ROOT, h
from test_phase1_postgres import run_probe

from tools.normal_wire import exact_equal, source_manifest
from tools.phase1_local import reserve_port
from tools.s02_web_probe import NativeChildren, durable, node_executable, owned_listener, vite_argv

WEB = ROOT / "web"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sources():
    files = [
        *[p for p in (WEB / "src").rglob("*") if p.is_file()],
        WEB / "index.html", WEB / "package-lock.json", WEB / "package.json",
        WEB / "e2e/runs-handoff.case.ts", WEB / "playwright.runs-handoff.config.ts",
        WEB / "e2e/handoff-redirect.mjs",
        WEB / "playwright.runs.config.ts", ROOT / "tools/phase1_local.py",
        *[Path(__file__).resolve().with_name(n) for n in (
            "verify_handoff_ui.py", "handoff.vite.mjs", "test_phase1_postgres.py",
            "operator_handoff_probe.py", "lease_recovery_probe.py",
        )],
    ]
    return source_manifest(ROOT) | {str(p.relative_to(ROOT)): digest(p.read_bytes()) for p in files}


def ready(native, proc, port, name, marker, inode=None):
    start = native.known[proc.pid]["start_ticks"]
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"{name} exited before startup")
        if marker in (native.output / name).read_text():
            actual = owned_listener(proc.pid, port, start, inode)
            if actual:
                durable(native.output / f"{name}.binding.json", {
                    "port": port, "inode": actual, "pid": proc.pid, "start": start,
                })
                return actual
        time.sleep(0.05)
    raise TimeoutError(f"no owned {name} listener")


def reference(client, stored, report):
    """Independent GETs checked against SQL and the two API epochs from M1-4."""
    assert stored[4] == [(True, *report["final_quota"])] and len(stored[0]) == 3
    rows, summaries, histories = [], [], []
    for run_id, request_id, *_ in stored[0]:
        detail, events = observe(client, stored, str(run_id))
        histories.append(digest(detail + b"\n" + events))
        summaries.append(json.loads(detail)["run"])
        rows.append({"id": str(run_id), "request": str(request_id),
                     "detail": digest(detail), "events": digest(events)})
        if len(rows) == 1:
            assert str(run_id) == report["inspection"]["run_id"]
            assert exact_equal(json.loads(events)["items"][-1], report["transition"])
    assert histories == report["before_restart"] == report["after_restart"]
    assert [r["state"] for r in summaries] == [report["transition"]["state"], "QUEUED", "SUCCEEDED"]
    assert [r["attempt"] for r in summaries] == [1, 0, 1]
    listing = client.get(RUNS + "?after=0&limit=20")
    assert listing.status_code == 200 and len(listing.content) <= 131072
    assert exact_equal(listing.json()["items"], summaries)
    return {"rows": rows, "list": digest(listing.content)}


def check_browser(output, expected_version):
    stats = json.loads((output / "results.json").read_bytes())["stats"]
    assert stats["expected"] == 6 and stats["skipped"] == stats["flaky"] == stats["unexpected"] == 0
    cases = list((output / "test-results").glob("*/observed.json"))
    matrix = {(lang, width) for lang in ("en", "ko") for width in (1440, 1024, 390)}
    for case in cases:
        record = json.loads(case.read_bytes())
        matrix.remove((record["lang"], record["width"]))
        assert record["version"] == expected_version
        assert not record["denied"] and not record["errors"]
        assert [r["source"] for r in record["log"]] == ["ui"] * 7 + ["lookup-control"] * 3
        for index, row in enumerate(record["log"]):
            body = case.parent / f"{row['context']['kind']}-{index}.body"
            assert body.stat().st_size == row["bytes"]
            assert digest(body.read_bytes()) == row["sha256"]
    assert not matrix


def run_browser(native, api, vite, port, web_port, api_inode, vite_inode, node, stopping):
    output = native.output
    if stopping():
        raise KeyboardInterrupt
    test = native.launch("browser", [
        node, str(WEB / "node_modules/playwright/cli.js"), "test", "--config",
        str(WEB / "playwright.runs-handoff.config.ts"), "--max-failures=1",
    ], {
        "I3_WEB_ORIGIN": f"http://127.0.0.1:{web_port}", "I3_WEB_OUTPUT": str(output),
        "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / ".cache/ms-playwright"),
    })
    deadline = time.monotonic() + 90
    while True:
        native.discover()
        if stopping():
            raise KeyboardInterrupt
        if time.monotonic() >= deadline:
            raise TimeoutError("handoff browser budget exhausted")
        for proc, number, inode in ((api, port, api_inode), (vite, web_port, vite_inode)):
            assert proc.poll() is None
            assert owned_listener(proc.pid, number, native.known[proc.pid]["start_ticks"], inode)
        if test.poll() is not None:
            break
        time.sleep(0.1)
    assert test.returncode == 0, "see retained browser.stdout and results.json"


@contextmanager
def listeners(output):
    # The Vite reservation closes before strict-port startup. On every exit,
    # after native retirement, prove that both listener ports can be rebound.
    ports = []
    try:
        with reserve_port(0) as api, reserve_port(0) as web:
            ports = [api.getsockname()[1], web.getsockname()[1]]
            yield api, web
    finally:
        released = []
        for port in ports:
            try:
                with reserve_port(port):
                    released.append(port)
            except OSError:
                continue
        durable(output / "ports.json", {"reserved": ports, "released": released})
        if released != ports:
            raise RuntimeError("handoff listener release unconfirmed")


def exercise(output, owner, state, node, expected_version, stopping):
    label = "handoff-" + state
    report = run_probe(owner, "operator_handoff_probe.py", label)
    owner.revalidate()
    if stopping():
        raise KeyboardInterrupt
    assert report["inspection"]["state"] == state
    running = state == "RUNNING"
    assert report["transition"]["type"] == ("REQUEUED" if running else "CANCELLED")
    assert report["transition"]["reason"] == ("LEASE_EXPIRED" if running else "LEASE_REVOKED")
    assert report["final_quota"] == [3, 2 if running else 1, 0, 196608]
    assert report["fresh_events"] == [
        "QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED", "SUCCEEDED",
    ]
    env = h.child_environment(output) | {"TMPDIR": tempfile.gettempdir()}
    with psycopg.connect(**h.connection_parameters(owner.socket), autocommit=True) as db:
        stored = snapshot(db)
        with listeners(output) as (listener, reservation):
            port, web_port = listener.getsockname()[1], reservation.getsockname()[1]
            assert {port, web_port}.isdisjoint({5173, 5180, 5175, 5182})
            fd = listener.fileno()
            native = NativeChildren(output, env)
            try:
                api = native.launch("api", [
                    sys.executable, "-m", "uvicorn", "ddospector.api.app:app", "--fd", str(fd),
                    "--workers", "1", "--no-proxy-headers", "--no-access-log",
                ], {
                    "DDOSPECTOR_RUN_DB_SOCKET": str(owner.socket),
                    "DDOSPECTOR_UI_STATE_PATH": str(owner.directory / label / "draft.json"),
                    "PYTHONPATH": str(ROOT / "src"),
                }, pass_fds=(fd,))
                inode = ready(native, api, port, "api.stderr", "Application startup complete.",
                              os.fstat(fd).st_ino)
                with httpx2.Client(base_url=f"http://127.0.0.1:{port}", timeout=2,
                                   trust_env=False, follow_redirects=False) as client:
                    assert client.get("/api/v1/health").status_code == 200
                    durable(output / "reference.json", reference(client, stored, report))
                assert stored == snapshot(db)
                reservation.close()
                vite = native.launch("vite", [*vite_argv(node, web_port), "--config",
                                              str(ROOT / "tests/runs/handoff.vite.mjs")],
                                     {"HANDOFF_API_PORT": str(port)})
                web_inode = ready(native, vite, web_port, "vite.stdout",
                                  f"http://127.0.0.1:{web_port}/")
                run_browser(native, api, vite, port, web_port, inode, web_inode, node, stopping)
                check_browser(output, expected_version)
            finally:
                native.retire_all()
                assert native.clean
        assert b"HANDOFF_REDIRECT_REFUSED" not in (output / "vite.stderr").read_bytes()
        assert snapshot(db) == stored
        owner.revalidate()
        durable(output / "readback.json", {"state": state, "transition": report["transition"],
                                           "unchanged": True, "ports_released": True})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    output = args.output
    if not __debug__ or Path(sys.prefix) != ROOT / ".venv" or Path.cwd() != ROOT:
        raise RuntimeError("use this checkout's .venv from its root without optimization")
    if not output.is_absolute() or output.resolve() != output or ROOT in output.parents:
        raise ValueError("new absolute private output outside the checkout required")
    output.mkdir(mode=0o700)
    node = node_executable()
    manifest = json.loads((WEB / "node_modules/playwright-core/browsers.json").read_bytes())
    (chromium,) = [row for row in manifest["browsers"] if row["name"] == "chromium"]
    before = sources()
    durable(output / "source.json", before)
    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        # Do not interrupt acquisition, the fixture's process-group cleanup or
        # native retirement. Check between bounded operations instead.
        stopping = True

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    for state in ("RUNNING", "CANCEL_REQUESTED"):
        if stopping:
            raise KeyboardInterrupt
        case = output / state
        case.mkdir(mode=0o700)
        with h.Harness(case) as owner:
            owner.bootstrap()
            if stopping:
                raise KeyboardInterrupt
            exercise(case, owner, state, node, chromium["browserVersion"], lambda: stopping)
        if stopping:
            raise KeyboardInterrupt
        last = json.loads(owner.journal.read_bytes().splitlines()[-1])
        assert last["event"] == "clean" and last["cid"] == owner.cid
        assert sources() == before
        print(state, "verified and retired", flush=True)


if __name__ == "__main__":
    main()
