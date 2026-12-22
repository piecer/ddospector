"""Opt-in A16 producer and offline parser replay. No application server is reused."""

import argparse
import json
import os
import signal
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path

from phase1_probe import ROOT, h

from tools.s02_web_probe import NativeChildren, node_executable


def _run(output, name, argv, extra, seconds, stopping):
    # Keep the harness allowlist, never copy PG, browser, proxy or loader settings.
    native = NativeChildren(output, h.child_environment(output) | {"TMPDIR": tempfile.gettempdir()})
    try:
        if stopping():
            raise KeyboardInterrupt
        end = time.monotonic() + seconds
        child = native.launch(name, argv, extra)
        while child.poll() is None:
            native.discover()
            if time.monotonic() >= end:
                if name == "producer":
                    # Give pytest a chance to unwind its owned database fixture.
                    child.send_signal(signal.SIGINT)
                    child.wait(timeout=40)
                raise TimeoutError(f"{name} exceeded its budget")
            if name == "browser" and stopping():
                raise KeyboardInterrupt
            time.sleep(0.1)
        if child.returncode:
            raise RuntimeError(f"{name} failed; inspect {output}/{name}.stdout and stderr")
    finally:
        native.retire_all()
        (output / "native-retirement.json").rename(output / f"{name}-retirement.json")
    if stopping():
        raise KeyboardInterrupt


def verify(output: Path):
    if not __debug__ or Path(sys.prefix) != ROOT / ".venv":
        raise RuntimeError("Use the checkout's unoptimized .venv/bin/python")
    if os.getenv("PW_TEST_CONNECT_WS_ENDPOINT") or os.getenv("SELENIUM_REMOTE_URL"):
        raise RuntimeError("A16 requires a local browser")
    node = node_executable()
    if output.resolve() != output or output.is_relative_to(ROOT):
        raise ValueError("Choose a new output directory outside the checkout")
    output.mkdir(mode=0o700)
    interrupted = False

    def stop(signum, frame):
        # Do not interrupt custody transfer or cut short pytest fixture cleanup.
        nonlocal interrupted
        interrupted = True

    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, stop)
    junit = output / "producer.xml"
    _run(
        output,
        "producer",
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "tests/runs/test_offline_client_wire.py",
            f"--junitxml={junit}",
        ],
        {},
        180,
        lambda: interrupted,
    )
    (case,) = ET.parse(junit).iter("testcase")
    if case.get("name") != "test_fresh_offline_client_wire" or any(
        case.find(tag) is not None for tag in ("skipped", "failure", "error")
    ):
        raise RuntimeError("A16 requires a passing, non-skipped owned database test")
    (capture,) = case.findall(".//property[@name='client_wire_directory']")
    # Never select a stale capture by time or glob.
    web = ROOT / "web"
    _run(
        output,
        "browser",
        [
            node,
            str(web / "node_modules/@playwright/test/cli.js"),
            "test",
            "--config",
            str(web / "playwright.runs-client.config.ts"),
        ],
        {
            "A16_OUTPUT": str(output),
            "A16_CAPTURE": capture.attrib["value"],
            "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / ".cache/ms-playwright"),
        },
        90,
        lambda: interrupted,
    )
    stats = json.loads((output / "results.json").read_bytes())["stats"]
    if stats["expected"] != 1 or any(stats[k] for k in ("skipped", "flaky", "unexpected")):
        raise RuntimeError("Incomplete A16 browser run")
    report = json.loads((output / "parity.json").read_bytes())
    manifest = json.loads((web / "node_modules/playwright-core/browsers.json").read_bytes())
    (version,) = [b["browserVersion"] for b in manifest["browsers"] if b["name"] == "chromium"]
    if report["version"] != version:
        raise RuntimeError("Unexpected Chromium version")
    print(f"{len(report['results'])} parser cases; evidence: {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    verify(parser.parse_args().output)
