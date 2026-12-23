"""The validation workflow keeps long independent suites parallel and the required gate honest."""

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"
RUNS_EXECUTED_WORKFLOW = ROOT / ".github" / "workflows" / "runs-executed.yml"
REQUIRED_PARTS = {"static", "python-api", "python-chat", "python-support", "web", "e2e"}
IMAGE_DIGEST = "sha256:1d04b9ba1d4996401f2552b51beda8187f175c0645c091e4781134fc9c9a3eef"


def job_block(text: str, name: str) -> str:
    match = re.search(rf"(?ms)^  {re.escape(name)}:\n(?P<body>.*?)(?=^  [a-z0-9-]+:|\Z)", text)
    assert match is not None, f"missing workflow job: {name}"
    return match.group(0)


def required_needs(block: str) -> set[str]:
    match = re.search(r"(?ms)^    needs:\n(?P<body>(?:      - [a-z0-9-]+\n)+)", block)
    assert match is not None, "required gate must have an explicit needs list"
    return {
        line.removeprefix("      - ").strip()
        for line in match.group("body").splitlines()
    }


def assert_required_gate(text: str) -> None:
    block = job_block(text, "docker-free")
    required_name = (
        "name: Docker-free gates (ruff + Python suites + web + browser E2E)"
    )
    assert required_name in block
    assert required_needs(block) == REQUIRED_PARTS
    assert "if: ${{ always() }}" in block
    for name in REQUIRED_PARTS:
        variable = name.upper().replace("-", "_") + "_RESULT"
        assert f"{variable}: ${{{{ needs.{name}.result }}}}" in block
        assert f'"${variable}" = success' in block


def test_long_docker_free_suites_are_split_across_independent_jobs():
    text = WORKFLOW.read_text()
    assert re.search(
        r"(?m)^on:\n  push:\n    branches:\n      - master\n  pull_request:$",
        text,
    )
    static = job_block(text, "static")
    assert "github.event.pull_request.base.sha || github.event.before" in static
    assert 'git cat-file -e "${BASE}^{commit}"' in static
    assert "git diff --check \"$BASE\" HEAD" in static
    assert "git hash-object -t tree /dev/null" in static
    assert "git diff --check \"$EMPTY_TREE\" HEAD" in static
    assert "run: make test-api" in job_block(text, "python-api")
    assert "run: make test-chat" in job_block(text, "python-chat")
    support = job_block(text, "python-support")
    assert "actions/setup-node@" in support
    assert "npm --prefix web ci" in support
    assert "make test-tooling" in support
    assert "make test-evidence" in support
    assert "make test-phase3-config" in support
    web = job_block(text, "web")
    assert "fetch-depth: 0" in web
    assert "actions/setup-python@" in web
    assert "astral-sh/setup-uv@" in web
    assert "uv sync --frozen" in web
    assert "npm --prefix web ci" in web
    assert "npm --prefix web test" in web
    assert "npm --prefix web run build" in web
    e2e = job_block(text, "e2e")
    assert "actions/setup-python@" in e2e
    assert "astral-sh/setup-uv@" in e2e
    assert "actions/setup-node@" in e2e
    assert "uv sync --frozen" in e2e
    assert "npm --prefix web ci" in e2e
    assert "playwright install --with-deps chromium" in e2e
    assert "run: make test-e2e-web\n" in e2e
    assert "run: make test-e2e\n" not in e2e
    runs = job_block(text, "runs-docker")
    assert "Container prerequisite classification (not acceptance)" in runs
    assert "runs owned PG tests when available" in runs
    assert "never installs or pulls" in runs
    assert "docker pull" not in runs
    assert "run: make test-runs-classify\n" in runs
    assert "run: make test-runs\n" not in runs
    assert "reports BLOCKED and exits 0" in runs
    assert_required_gate(text)


def test_required_gate_definition_rejects_a_missing_dependency():
    text = WORKFLOW.read_text()
    mutated = text.replace("      - python-chat\n", "", 1)
    with pytest.raises(AssertionError):
        assert_required_gate(mutated)


def test_runs_acceptance_requires_a_preloaded_dedicated_runner():
    text = RUNS_EXECUTED_WORKFLOW.read_text()
    assert re.search(r"(?m)^on:\n  workflow_dispatch:$", text)
    assert "runs-on: [self-hosted, linux, x64, ddospector-runs]" in text
    assert "docker pull" not in text
    assert f'IMAGE_DIGEST: "{IMAGE_DIGEST}"' in text
    assert 'test "$ACTUAL_IMAGE_ID" = "$IMAGE_DIGEST"' in text
    required = [text.index(s) for s in (
        'actions/setup-node@', 'npm --prefix web ci', 'playwright install --no-shell chromium',
        'test "$ACTUAL_IMAGE_ID" = "$IMAGE_DIGEST"',
        'run: make test-runs\n', 'run: make test-e2e\n',
    )]
    assert required == sorted(required)
    assert "persist-credentials: false" in text


def test_actions_are_immutable_and_checkout_does_not_persist_credentials():
    text = WORKFLOW.read_text() + "\n" + RUNS_EXECUTED_WORKFLOW.read_text()
    uses = re.findall(r"(?m)^\s+- uses: (\S+)", text)
    assert uses
    assert all(re.fullmatch(r"[^@]+@[0-9a-f]{40}", action) for action in uses)
    checkout_count = sum(action.startswith("actions/checkout@") for action in uses)
    assert checkout_count > 0
    assert text.count("persist-credentials: false") == checkout_count
