"""Strict local Runs gates. Classification-only CI deliberately uses a different target."""

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
from uuid import uuid4

from tools import s02_harness as h
from tools.normal_wire import parse_json_exact, sha

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "implementation-evidence"
PRODUCER = "test_fresh_offline_client_wire"


def require(condition, reason):
    if not condition:
        raise RuntimeError(f"BLOCKED: {reason}")


def prerequisites(*, browser=False):
    require(__debug__ and Path(sys.prefix) == ROOT / ".venv", "use the checkout's Python")
    require(not (ROOT / ".venv").is_symlink(), "shared virtual environment")
    require(not any(k.startswith(("DDOSPECTOR_", "AIDDOS_")) for k in os.environ),
            "ambient application settings")
    require(not os.getenv("PYTEST_ADDOPTS"), "unset PYTEST_ADDOPTS for the full Runs suite")
    require(shutil.which("node") and shutil.which("npm"), "Node and npm required")
    require((ROOT / "web/node_modules/.bin/vitest").is_file(), "run make setup")
    if browser:
        remote = os.getenv("PW_TEST_CONNECT_WS_ENDPOINT") or os.getenv("SELENIUM_REMOTE_URL")
        require(not remote, "local Chromium required")
        require(not tempfile.gettempdir().startswith(str(ROOT) + os.sep), "TMPDIR inside checkout")
        # The supervised launchers use the full browser in the default user cache.
        cache = str(Path.home() / ".cache/ms-playwright")
        require(os.getenv("PLAYWRIGHT_BROWSERS_PATH", cache) == cache, "use default browser cache")
        code = "require('fs').accessSync(require('playwright').chromium.executablePath(), 1)"
        check = subprocess.run(["node", "-e", code], cwd=ROOT / "web", check=False)
        require(not check.returncode, "install matching full Chromium with make setup")
    # Use the same local socket and sanitized environment as the harness. No pull or create.
    with tempfile.TemporaryDirectory() as folder:
        docker = h.Docker(Path(folder), lambda _: None)
        image = docker.call("image", "inspect", h.IMAGE, "--format", "{{.Id}}")
        if image.timed_out:
            raise TimeoutError("Docker image lookup timed out")
        require(not image.code and image.stdout.strip() == h.IMAGE_ID, "pinned PG image required")


def capture_for(suite, evidence, invocation):
    cases = list(suite.iter("testcase"))
    require(suite.get("tests") == str(len(cases)), "incomplete JUnit")
    for key, tag in (("errors", "error"), ("failures", "failure"), ("skipped", "skipped")):
        require(suite.get(key) == "0" and not list(suite.iter(tag)), f"Runs JUnit {key}")
    producers = [c for c in cases if c.get("name") == PRODUCER]
    require(len(producers) == 1, "missing or duplicate producer")
    case = producers[0]
    require(case.get("classname") == "tests.runs.test_offline_client_wire", "wrong producer")

    def field(name):
        values = [v.get("value") for v in case.iter("property") if v.get("name") == name]
        require(len(values) == 1 and values[0], f"missing or duplicate {name}")
        return values[0]

    require(field("runs_invocation") == invocation, "wrong Runs invocation")
    directory = Path(field("client_wire_directory"))
    cases_root = evidence / "cases"
    require(directory.is_relative_to(cases_root), "foreign capture")
    pattern = PRODUCER + r"-[a-f0-9]{32}/aiddos-i0-[a-f0-9]{32}/application-client-wire"
    require(re.fullmatch(pattern, str(directory.relative_to(cases_root))), "wrong capture path")
    wire = directory / "wire.json"
    require(wire.resolve() == wire and wire.is_file(), "missing or redirected capture")
    content = wire.read_bytes()
    require(sha(content) == field("wire_sha256"), "capture digest mismatch")
    return directory, content


def check_parity(receipt, invocation, wire):
    report = parse_json_exact(receipt.read_bytes())
    require(report["id"] == invocation and report["digest"] == sha(wire), "stale parity receipt")
    expected = [
        {"label": "http:" + row["label"], "sha256": row["sha256"], "verdict": row["expected"]}
        for row in parse_json_exact(wire)
    ]
    actual = [r for r in report["results"] if r["label"].startswith("http:")]
    require(expected and actual == expected, "missing or changed HTTP verdicts")
    print(f"Runs Node parity: {len(actual)} HTTP / {len(report['results'])} total; {receipt}")


def start():
    # Only this value goes to the calling Make recipe's stdout.
    invocation = uuid4().hex
    xml = EVIDENCE / f"test-runs-{invocation}.xml"
    receipt = xml.with_suffix(".json")
    require(not any(os.path.lexists(p) for p in (xml, receipt)), "existing Runs output")
    print(invocation)


def parity():
    # No glob, latest-file lookup or fallback to a frozen corpus.
    invocation = os.getenv("S02_RUNS_INVOCATION", "")
    require(re.fullmatch("[a-f0-9]{32}", invocation), "missing Runs invocation")
    xml = EVIDENCE / f"test-runs-{invocation}.xml"
    receipt = xml.with_suffix(".json")
    require(not os.path.lexists(receipt), "existing Node receipt")
    require(xml.resolve() == xml and xml.is_file(), "missing or redirected Runs JUnit")
    (suite,) = ET.parse(xml).iter("testsuite")
    capture, wire = capture_for(suite, EVIDENCE, invocation)
    env = os.environ | {"A16_CAPTURE": str(capture), "S02_WIRE_SHA256": sha(wire)}
    subprocess.run(["npm", "--prefix", "web", "run", "test:runs-parity"],
                   cwd=ROOT, env=env, check=True)
    require((capture / "wire.json").read_bytes() == wire, "capture changed during parity")
    require(receipt.resolve() == receipt and receipt.is_file(), "missing Node receipt")
    check_parity(receipt, invocation, wire)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("test", "browser", "parity"))
    args = parser.parse_args()
    os.umask(0o077)
    require((EVIDENCE / "cases").resolve() == EVIDENCE / "cases", "redirected evidence directory")
    if args.mode == "parity":
        parity()
        return
    try:
        prerequisites(browser=args.mode == "browser")
        if args.mode == "test":
            EVIDENCE.mkdir(mode=0o700, exist_ok=True)
            start()
    except h.PrerequisiteMissing as error:
        sys.exit(f"BLOCKED: {error}")


if __name__ == "__main__":
    main()
