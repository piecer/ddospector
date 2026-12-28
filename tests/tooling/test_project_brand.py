"""Current branding and public commands, without loading the application."""

import json
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_distribution_names_and_positioning():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
    assert project["name"] == "ddospector"
    assert project["description"] == "AI-Powered DDoS Defense Validation Framework"
    package = json.loads((ROOT / "web/package.json").read_text())
    lock = json.loads((ROOT / "web/package-lock.json").read_text())
    assert package["name"] == lock["name"] == lock["packages"][""]["name"] == "ddospector-ui"


def test_current_documentation_uses_requested_identity():
    readme = (ROOT / "README.md").read_text()
    assert readme.startswith("# DDoSpector\n")
    assert "AI-Powered DDoS Defense Validation Framework" in readme
    assert "Find the gaps before attackers do." in readme
    assert (
        "AI-powered open-source framework for automated DDoS defense testing, "
        "mitigation gap discovery, and security validation."
    ) in readme
    assert (ROOT / "docs/UI_GUIDE_KO.md").read_text().startswith("# DDoSpector")


def test_public_make_commands_use_ddospector_entrypoints():
    makefile = (ROOT / "Makefile").read_text()
    assert "DDoSpector · local UI workspace" in makefile
    assert ".venv/bin/python -m uvicorn ddospector.api.app:app" in makefile
    assert ".venv/bin/python -m ddospector.runs.migrate" in makefile
    assert "--workers 1 --no-proxy-headers" in makefile


def test_worker_examples_select_one_run_instead_of_starting_the_daemon():
    # The documented command selects only an explicit Run. Missing mode is a CLI error.
    entry = ".venv/bin/python -m ddospector.runs.worker"
    guide = (ROOT / "docs/NAMING.md").read_text()
    examples = [
        line.strip() for line in guide.splitlines()
        if re.search(r"-m\s+(?:aiddos|ddospector)\.runs\.worker\b", line)
    ]
    assert examples == [f'{entry} --run-id "$RUN_ID"']
    makefile = (ROOT / "Makefile").read_text()
    assert "worker: worker-once" in makefile.splitlines()
    assert f'worker-once:\n\t{entry} --run-id "$$RUN_ID"\n' in makefile


def test_all_owned_uvicorn_cli_paths_pin_one_worker():
    sources = [
        (ROOT / "Makefile").read_text(),
        (ROOT / "web/playwright.config.ts").read_text(),
        (ROOT / "tools/phase1_local.py").read_text(),
        (ROOT / "tools/s02_web_probe.py").read_text(),
        (ROOT / "tests/api/smoke_loopback.py").read_text(),
        (ROOT / "docs/NAMING.md").read_text(),
    ]
    for source in sources:
        assert "--workers" in source
        assert '"1"' in source or "--workers 1" in source


def test_setup_installs_the_browser_used_by_playwright():
    makefile = (ROOT / "Makefile").read_text()
    assert "npm --prefix web exec -- playwright install --no-shell chromium" in makefile
    for name in (
        "playwright.config.ts",
        "playwright.chat.config.ts",
        "playwright.chat-tools.config.ts",
        "playwright.phase1.config.ts",
        "playwright.runs.config.ts",
    ):
        assert 'channel: "chromium"' in (ROOT / "web" / name).read_text(), name
    focus = (ROOT / "web/playwright.runs-focus.config.ts").read_text()
    parity = (ROOT / "web/playwright.runs-parity.config.ts").read_text()
    assert "executablePath: process.env.FOCUS_CHROMIUM" in focus
    assert 'from "./playwright.runs-focus.config"' in parity


def test_default_browser_suite_has_hosted_runner_headroom():
    config = (ROOT / "web/playwright.config.ts").read_text()
    match = re.search(r"globalTimeout:\s*([0-9_]+)", config)
    assert match is not None
    # A hosted run hit the five-minute suite cap without a single test timeout.
    assert int(match.group(1).replace("_", "")) == 450_000
    assert "\n  timeout: 45_000," in config
    assert "expect: { timeout: 7_000 }" in config
    assert "workers: 1," in config and "retries: 0," in config


def test_live_deployment_docs_pin_the_authenticated_tls_ingress():
    development = (ROOT / "docs/DEVELOPMENT_ACCESS.md").read_text()
    for text in (
        "인증된 TLS reverse proxy",
        "127.0.0.1:5173",
        "WebSocket upgrade",
        "browser의 외부 `Origin`은 그대로",
        "Vite upstream의 `Host`는 `127.0.0.1:5173`으로 재작성",
        "직접 5173/5180 접근",
    ):
        assert text in development
    for path in (
        ROOT / "README.md",
        ROOT / "docs/UI_IMPLEMENTATION_CONTRACT.md",
        ROOT / "docs/CHAT_TOOLS_CONTRACT.md",
    ):
        source = path.read_text()
        assert "authenticated TLS reverse" in source
        assert "loopback" in source
    assert "explicit unauthenticated development\nLAN exception" not in (
        ROOT / "docs/UI_IMPLEMENTATION_CONTRACT.md"
    ).read_text()
