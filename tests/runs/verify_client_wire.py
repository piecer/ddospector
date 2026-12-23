"""Opt-in A16 replay and A17/A19 controlled browser checks. No service is reused."""

import argparse
import hashlib
import json
import os
import re
import signal
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path

from layout_readback import check_layout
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


def check_recovery(output, wire, version):
    # Expect every scenario in both languages, with independent storage rows.
    required = {
        f"initial read {fault}"
        for fault in ("before", "after", "corrupt", "version", "overlimit", "digest")
    }
    for op in ("set", "update", "remove"):
        required.update(
            f"{op} {fault}"
            for fault in ("before", "after", "silent", "unknown", "invalid", "foreign")
        )
    required.update({"set null", "update null"})
    required.update(
        f"interleaved {kind} checkpoint" for kind in ("advanced", "foreign", "conflict")
    )
    required.update(
        {
            "cold history, stale list and events, sticky terminal",
            "create timeout retains the intent without retry",
            "read timeout retains the intent without retry",
            "dropped ACK, reload, retry and explicit same-key replay",
            "failed matching A cannot downgrade or adopt a foreign run",
            "held A, independent B cancellation pending",
            "held A, independent B cancellation terminal",
            "held A, independent B cancellation timeout",
            "late ordinary A drop after B receipt and selection",
            "late ordinary A success after B receipt and selection",
            "nonterminal verified GET clears only the receipt, not the observation",
            "one outstanding poll and deadline survive locale, list and same selection",
            "ordinary lookup discovers acquired submission",
            "ordinary lookup discovers captured submission",
            "ordinary lookup discovers retired submission",
            "pending create survives details close, locale switch and unmount",
            "queued A read is retired when saved recovery clears off-view",
            "uncleared receipt requires explicit retry, not poll or storage recheck",
            "held terminal rejects regression until an exact retry",
            "cleared checkpoint rejects a same-ID older poll without a list",
            "storage disabled throughout the document",
            "late A after A clear and B acquisition",
            "history reselection binds a failed direct lookup",
            "failed cancellation stays blocked through replay ACK and failed GET",
            "unsaved checkpoint survives a second removal fault",
        }
    )
    report = json.loads((output / "results.json").read_bytes())
    stats = report["stats"]
    assert not report["errors"] and not any(stats[k] for k in ("skipped", "unexpected", "flaky"))
    (suite,) = report["suites"]
    assert suite["file"] == "runs-recovery.case.ts"
    seen = {"en": set(), "ko": set()}
    assets = None
    for spec in suite["specs"]:
        (test,) = spec["tests"]
        (attempt,) = test["results"]
        assert spec["ok"] and test["status"] == "expected"
        assert attempt["status"] == "passed" and not attempt["errors"] and not attempt["retry"]
        locale, name = spec["title"].split(" ", 1)
        assert name not in seen[locale]
        seen[locale].add(name)
        assert re.fullmatch("[a-f0-9-]+", spec["id"])
        row = json.loads((output / (spec["id"] + ".json")).read_bytes())
        assert row["title"] == spec["title"] and row["scope"] == "controlled-browser-not-server"
        assert row["wire"] == wire and row["version"] == version and not row["errors"]
        assert row["snapshots"][-1]["label"] == "end" and row["requests"]
        assert all(not s["violations"] for s in row["snapshots"])
        if assets is None:
            assets = row["assets"]
            assert "/index.html" in assets and any(k.endswith(".js") for k in assets)
        assert row["assets"] == assets
    assert required <= seen["en"] == seen["ko"]
    assert stats["expected"] == len(suite["specs"])
    print(f"{stats['expected']} controlled Chromium recovery cases; evidence: {output}")


def verify(output: Path, *, recovery_ui=False, layout_ui=False):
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
    directory = Path(capture.attrib["value"])
    for enabled, name in ((recovery_ui, "recovery"), (layout_ui, "layout")):
        if not enabled:
            continue
        wire = hashlib.sha256((directory / "wire.json").read_bytes()).hexdigest()
        assert wire == report["input"]
        destination = output / name
        destination.mkdir(mode=0o700)
        _run(
            destination,
            "browser",
            [
                node,
                str(web / "node_modules/@playwright/test/cli.js"),
                "test",
                "--config",
                str(web / f"playwright.runs-{name}.config.ts"),
            ],
            {
                "A17_OUTPUT": str(destination),
                "A16_CAPTURE": capture.attrib["value"],
                "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / ".cache/ms-playwright"),
            },
            620,
            lambda: interrupted,
        )
        if name == "recovery":
            check_recovery(destination, wire, version)
        else:
            check_layout(destination, directory, wire, version)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--recovery-ui", action="store_true", help="Also run A17 in EN and KO")
    parser.add_argument("--layout-ui", action="store_true", help="Also run A19 keyboard and layout")
    args = parser.parse_args()
    verify(args.output, recovery_ui=args.recovery_ui, layout_ui=args.layout_ui)
