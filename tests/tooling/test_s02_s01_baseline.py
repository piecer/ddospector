"""A01: bind the isolated probe's expectations to S01, not the app under test."""

import ast
import os
import subprocess
from pathlib import Path

from tests.runs.s01_legacy import CLOSED_RESPONSES, DENIALS, INHERITED

ROOT = Path(__file__).resolve().parents[2]
S01 = "88c20a4ad29eda7a1ca2e95e3263309d8bf6098e"


def git(*args):
    # Never fetch, import or execute the historical application.
    return subprocess.check_output(
        ["git", "--no-replace-objects", *args],
        cwd=ROOT,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    )


def source(name):
    return ast.parse(git("cat-file", "blob", f"{S01}:src/aiddos/api/{name}.py"))


def test_s01_inventory_matches_the_frozen_runs_contract():
    contract = (ROOT / "docs/stages/S02_RUNS.md").read_text(encoding="utf-8")
    assert f"Base: `{S01}` (188 protected product files)" in contract
    tree = git("rev-parse", f"{S01}^{{tree}}").strip()
    assert tree == b"afd32c500d1908da46adc22cac9351b31dbc3295"
    entries = git("ls-tree", "-rz", S01).removesuffix(b"\0").split(b"\0")
    assert len(entries) == 188 and all(row.startswith(b"100644 blob ") for row in entries)


def endpoints(module, factory, owner):
    # Only these immutable factories are parsed. Include both decorators on the AI refusal.
    (function,) = [
        n for n in source(module).body if isinstance(n, ast.FunctionDef) and n.name == factory
    ]
    prefix = ""
    if owner == "router":
        (router,) = [
            n.value
            for n in function.body
            if isinstance(n, ast.Assign)
            and isinstance(n.value, ast.Call)
            and n.value.func.id == "APIRouter"
        ]
        (prefix,) = [ast.literal_eval(k.value) for k in router.keywords if k.arg == "prefix"]
    for endpoint in function.body:
        if not isinstance(endpoint, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for decorator in endpoint.decorator_list:
            assert decorator.func.value.id == owner
            method = decorator.func.attr
            if method != "exception_handler":
                yield method.upper(), prefix + ast.literal_eval(decorator.args[0]), endpoint


def test_s01_routes_and_closed_responses_match_the_preservation_probe():
    routes = []
    denials = {}
    for method, path, endpoint in (
        *endpoints("app", "create_app", "application"),
        *endpoints("scenarios", "scenario_router", "router"),
    ):
        routes.append((method, path))
        if endpoint.name.startswith("deny_"):
            (statement,) = endpoint.body
            assert method == "POST" and statement.value.func.id == "error_response"
            denials[path] = ast.literal_eval(statement.value.args[0])
    assert len(routes) == len(set(routes)) == 18 and len(denials) == 4
    (errors,) = [
        ast.literal_eval(n.value)
        for n in source("errors").body
        if isinstance(n, ast.Assign) and n.targets[0].id == "ERRORS"
    ]
    historical = {code: errors[code] for code in denials.values()}
    assert historical["LIVE_NOT_AVAILABLE"] == (
        409,
        "LIVE execution is unavailable in this draft workspace.",
    )
    # D3 retains the current wording; the historical difference is not a second option.
    current = {
        **historical,
        "LIVE_NOT_AVAILABLE": (409, "LIVE execution requires the operator runtime authority."),
    }
    assert sorted(routes) == sorted(INHERITED)
    assert denials == DENIALS
    assert current == CLOSED_RESPONSES
