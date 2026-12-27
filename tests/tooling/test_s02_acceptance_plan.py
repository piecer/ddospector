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
# Bind each row independently of the plan. Even two tests in the same module
# can prove different obligations (e.g. A02 restart vs A03 revoked reads).
PYTHON_WITNESSES = {
    "A01": ("offline_preservation", "test_offline_preserves_scenario_owner_and_legacy_routes"),
    "A02": ("offline_repository", "test_offline_actual_http_process_and_same_volume_restart"),
    "A03": ("offline_repository", "test_revoked_registry_read_cannot_admit"),
    "A04": ("offline_repository", "test_recovery_across_commit_with_unavailable_source"),
    "A05": ("worker_lifecycle", "test_worker_two_competitors_third_heartbeat"),
    "A06": ("worker_lifecycle", "test_worker_sigstop_old_generation_fenced"),
    "A07": ("phase1_postgres", "test_supervised_cancel_publication_race"),
    "A08": ("worker_lifecycle", "test_worker_completion_precommit_atomic_rollback"),
    "A09": ("worker_lifecycle", "test_worker_real_outage_reconnect"),
    "A10": ("worker_lifecycle", "test_worker_unaccelerated_300s_queued_deadline"),
    "A11": ("offline_capacity", "test_only_actual_retirement_refunds_one_slot"),
    "A12": ("boundary", "test_s02_closed_route_order_and_source_isolation"),
    "A13": ("http_producer", "test_http_outage_restart_all_read_families_no_cache"),
    "A14": ("offline_worker_manifest", "test_same_capture_has_identical_published_bytes"),
    "A15": ("offline_integrity", "test_selected_worker_refusals_and_modeled_disposal"),
    "A20": ("offline_release", "test_release_lifespan"),
}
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
    alignment = (DOCS / "S02_CONTRACT_ALIGNMENT.md").read_text(encoding="utf-8")
    assert re.findall(r"^\| (D\d+) \|", alignment, re.M) == [f"D{i}" for i in range(1, 8)]
    # Follow-up decisions are distinct from implementation and stage acceptance.
    decided = re.findall(r"^\| (D\d+) \| [^|]+ \| \*\*확정\*\*:", alignment, re.M)
    assert decided == ["D1", "D2", "D3", "D4", "D5"]


def test_worker_decisions_keep_their_own_deferred_rows():
    alignment = (DOCS / "S02_CONTRACT_ALIGNMENT.md").read_text(encoding="utf-8")
    section = alignment.split('<a id="worker-entry-decisions"></a>', 1)[1].split("\n## ", 2)[1]
    decisions = re.findall(r"^- \*\*(D\d+) / ([^*]+)\*\*:", section, re.M)
    assert decisions == [("D1", "A05·A09"), ("D2", "A06·A09·A15"), ("D4", "A05·A10·A14")]
    held = {item for item, scope, *_ in rows(PLAN) if scope == "W2 보류"}
    for decision, affected in decisions:
        assert set(affected.split("·")) <= held, decision


def test_s02_client_review_keeps_existing_and_additional_witnesses_separate():
    # The original receipt review includes A04; the proposed R01 delta does not.
    def scopes(text):
        # Read the finding ID at the start of a ledger row or plan bullet, not prose.
        pattern = r"^(?:\| |- `)(S02-CLIENT-[A-Z0-9-]+)(?: \||`)(.*)$"
        return [
            (finding, re.findall(r"\bA\d+\b", details))
            for finding, details in re.findall(pattern, text, re.M)
        ]

    ledger = CONTRACT.split("## 12. Correction trace", 1)[1]
    assert scopes(PLAN) == scopes(ledger) == [
        ("S02-CLIENT-C01", ["A04", "A16", "A17", "A18"]),
        ("S02-CLIENT-C01-R01", ["A16", "A17", "A18"]),
    ]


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
    expected = {item: f"web/e2e/runs-{case}.case.ts" for item, case in BROWSER.items()}
    for item, (module, function) in PYTHON_WITNESSES.items():
        suite = "api" if item == "A12" else "runs"
        expected[item] = f"tests/{suite}/test_{module}.py::{function}"
    witnesses = rows(PLAN)
    assert [row[0] for row in witnesses] == sorted(expected)
    for item, _, target, _, _ in witnesses:
        assert target == f"`{expected[item]}`", item
        name, _, function = expected[item].partition("::")
        path = ROOT / name
        assert path.resolve() == path and path.is_file(), item
        if item in BROWSER:
            config = "replay" if item == "A18" else BROWSER[item]
            owner = ROOT / f"web/playwright.runs-{config}.config.ts"
            assert f'"{path.name}"' in owner.read_text(encoding="utf-8"), item
        else:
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
