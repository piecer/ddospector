"""Keep the local witness index reviewable. These checks never award stage acceptance."""

import ast
import json
import re
from pathlib import Path

from aiddos.api.errors import ERRORS, error_response

ROOT = Path(__file__).resolve().parents[2]
DOCS = ROOT / "docs"
CONTRACT = (DOCS / "stages/S02_RUNS.md").read_text(encoding="utf-8")
PLAN = (DOCS / "S02_ACCEPTANCE_PLAN.md").read_text(encoding="utf-8")
BROWSER = {"A16": "client", "A17": "recovery", "A18": "pipeline", "A19": "layout"}


def rows(text):
    # Keep duplicates visible instead of overwriting an earlier entry by ID.
    return [
        [value.strip() for value in line.strip("|").split("|")]
        for line in text.splitlines()
        if re.match(r"^\| A[0-9]+ \|", line)
    ]


def test_s02_plan_tracks_the_current_matrix_not_the_historical_checkpoint():
    status = (DOCS / "S02_VERIFICATION_STATUS.md").read_text(encoding="utf-8")
    carry = status.split("### What carries forward\n", 1)[1]
    current, _ = carry.split("## Historical checkpoint", 1)
    required = [f"A{i:02d}" for i in range(1, 21)]
    for text in (CONTRACT, current, PLAN):
        assert [r[0] for r in rows(text)] == required
    proposal = (DOCS / "S02_CONTRACT_ALIGNMENT.md").read_text(encoding="utf-8")
    assert re.findall(r"^\| (D\d+) \|", proposal, re.M) == [f"D{i}" for i in range(1, 8)]


def test_s02_local_witnesses_cannot_silently_replace_deferred_reviews():
    # An actual adjudication must update this policy and the plan together.
    holds = {"A01": "정책", "A20": "인수 보류"}
    for number in (5, 6, 7, 8, 9, 10, 14, 15, 18):
        holds[f"A{number:02d}"] = "W2 보류"
    for item, scope, _, observation, remaining in rows(PLAN):
        assert scope == holds.get(item, "로컬"), item
        assert observation and remaining and observation != remaining, item


def test_s02_representative_witnesses_resolve_in_their_own_suites():
    # Check static discovery only. The release check must still inspect actual results.
    for item, _, target, _, _ in rows(PLAN):
        assert target.startswith("`") and target.endswith("`"), item
        name, _, function = target[1:-1].partition("::")
        path = ROOT / name
        assert path.resolve() == path and path.is_file(), item
        if item in BROWSER:
            assert not function and name == f"web/e2e/runs-{BROWSER[item]}.case.ts"
            config = "replay" if item == "A18" else BROWSER[item]
            owner = ROOT / f"web/playwright.runs-{config}.config.ts"
            assert f'"{path.name}"' in owner.read_text(encoding="utf-8"), item
        else:
            assert path.parent == ROOT / "tests" / ("api" if item == "A12" else "runs")
            assert path.match("test_*.py") and function.startswith("test_")
            definitions = ast.parse(path.read_bytes()).body
            names = [n.name for n in definitions if isinstance(n, ast.FunctionDef)]
            assert names.count(function) == 1, item


def test_s02_new_error_responses_match_the_frozen_wire_table():
    # Do not weaken the historical LIVE text discrepancy into a two-message allowlist.
    entries = re.findall(r"^\| (RUN_\w+) \| (\d+) \| ([^|]+) \|$", CONTRACT, re.M)
    registered = sorted(k for k in ERRORS if k.startswith("RUN_"))
    assert sorted(code for code, _, _ in entries) == registered
    assert entries
    for code, status, message in entries:
        reply = error_response(code)
        assert reply.status_code == int(status)
        assert json.loads(bytes(reply.body)) == {"code": code, "message": message}
