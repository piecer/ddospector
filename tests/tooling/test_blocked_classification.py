"""Environment absence reports BLOCKED; it is never counted as a pass or a product defect."""

import contextlib
import importlib.util
from pathlib import Path

import pytest

from tools import blockage
from tools import s02_harness as h

ROOT = Path(__file__).resolve().parents[2]


def runs_conftest():
    spec = importlib.util.spec_from_file_location(
        "runs_conftest_under_test", ROOT / "tests" / "runs" / "conftest.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_prerequisite_absence_is_a_blocked_class_not_a_plain_failure():
    assert issubclass(h.PrerequisiteMissing, h.Blocked)
    assert blockage.reason("DOCKER_MISSING").startswith(blockage.BLOCKED)
    assert "not executed" in blockage.reason("DOCKER_MISSING")


def test_docker_detection_uses_the_sanitized_path(monkeypatch):
    monkeypatch.setattr(blockage.shutil, "which", lambda *a, **k: None)
    assert blockage.docker_available() is False
    monkeypatch.setattr(blockage.shutil, "which", lambda *a, **k: "/usr/bin/docker")
    assert blockage.docker_available() is True


def test_report_hook_skips_prerequisite_absence_and_keeps_custody_failure_red():
    conftest = runs_conftest()

    class ExcInfo:
        def __init__(self, exc):
            self.value = exc

    class Call:
        def __init__(self, exc):
            self.excinfo = ExcInfo(exc)

    class Outcome:
        def __init__(self, report):
            self._report = report

        def get_result(self):
            return self._report

    class Report:
        def __init__(self, exc):
            self.outcome = "failed"
            self.longrepr = str(exc)

    def drive(exc):
        report = Report(exc)
        generator = conftest.pytest_runtest_makereport(None, Call(exc))
        generator.send(None)
        with contextlib.suppress(StopIteration):
            generator.send(Outcome(report))
        return report

    blocked = drive(h.PrerequisiteMissing("DOCKER_MISSING"))
    assert blocked.outcome == "skipped"
    assert isinstance(blocked.longrepr, tuple), "pytest renders skip longrepr as a tuple"
    assert blockage.reason_of(blocked).startswith(blockage.BLOCKED)

    custody = drive(h.Blocked("CUSTODY_LOST"))
    assert custody.outcome == "failed"
    assert "CUSTODY_LOST" in str(custody.longrepr)


def test_requires_docker_items_are_blocked_when_the_runtime_is_absent(monkeypatch):
    conftest = runs_conftest()
    monkeypatch.setattr(blockage.shutil, "which", lambda *a, **k: None)

    class Item:
        def __init__(self, marker):
            self.marker = marker
            self.added = None

        def get_closest_marker(self, name):
            return self.marker if name == "requires_docker" else None

        def add_marker(self, marker):
            self.added = marker

    marked = Item(pytest.mark.requires_docker)
    plain = Item(None)
    conftest.pytest_collection_modifyitems(None, [marked, plain])
    assert str(getattr(marked.added, "kwargs", {}).get("reason", "")).startswith(blockage.BLOCKED)
    assert plain.added is None

    monkeypatch.setattr(blockage.shutil, "which", lambda *a, **k: "/usr/bin/docker")
    still = Item(pytest.mark.requires_docker)
    conftest.pytest_collection_modifyitems(None, [still])
    assert still.added is None


def test_blocked_skips_are_aggregated_separately_from_passes():
    class Report:
        def __init__(self, reason):
            self.longrepr = reason

    # pytest-native skip shape: (path, lineno, "Skipped: <reason>")
    reason = f"Skipped: {blockage.reason('DOCKER_MISSING')}"
    native = Report(("tests/runs/test_harness.py", 6, reason))
    stats = {
        "passed": [object(), object()],
        "skipped": [
            native,
            Report(blockage.reason("DOCKER_MISSING")),
            Report(blockage.reason("IMAGE_NOT_CACHED")),
            Report("ordinary skip"),
        ],
    }
    counts = blockage.blocked_counts(stats)
    assert sum(counts.values()) == 3
    assert all(key.startswith(blockage.BLOCKED) for key in counts)
    summary = blockage.summary(counts, passed=2)
    assert "BLOCKED" in summary
    assert "not counted as passed" in summary
    assert "2 passed" in summary
    assert summary.count("3 ") >= 1 or "3 BLOCKED" in summary


def test_absent_pinned_image_lookup_is_blocked_not_failure(tmp_path):
    class StubBackend:
        def __init__(self, result):
            self.result = result

        def call(self, *args, timeout):
            return self.result

    def drive(result):
        harness = h.Harness(tmp_path, backend=StubBackend(result))
        try:
            harness.call("image", "inspect", h.IMAGE)
        except h.Blocked as exc:
            return exc
        raise AssertionError("a failing child lookup must raise")

    absent = drive(h.Result(code=1, stdout="", stderr="no such image"))
    assert isinstance(absent, h.PrerequisiteMissing)
    assert str(absent) == "IMAGE_NOT_PRESENT"
    assert h.classify_child_failure(("image", "inspect", h.IMAGE), 1, False) == "BLOCKED"

    timed_out = drive(h.Result(code=0, stdout="", stderr="", timed_out=True))
    assert not isinstance(timed_out, h.PrerequisiteMissing), "a timeout is a failure, not BLOCKED"
    assert str(timed_out) == "DOCKER_COMMAND_UNCONFIRMED"
    assert h.classify_child_failure(("image", "inspect", h.IMAGE), 0, True) == "FAILURE"
    short = ("version", "--format", "{{json .}}")
    assert h.classify_child_failure(short, 1, False) == "FAILURE"


def load_unicode_tool():
    path = ROOT / "web" / "src" / "pages" / "ai-settings" / "tools" / "generate_unicode.py"
    spec = importlib.util.spec_from_file_location("generate_unicode_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_unicode_gate_reports_blockage_when_the_recorded_runtime_is_absent(monkeypatch, capsys):
    gen = load_unicode_tool()
    monkeypatch.setattr(gen.unicodedata, "unidata_version", "15.1.0")
    label = gen.runtime_label()
    assert label.startswith("BLOCKED:")
    assert "prerequisite absent, not executed" in label

    monkeypatch.setattr("sys.argv", ["generate_unicode.py", "--check"])
    gen.main()
    out = capsys.readouterr().out
    assert out.startswith("BLOCKED:")
    assert "checked" not in out, "a blocked gate compares nothing and is never a pass"


def test_requires_docker_marker_is_registered():
    text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert "requires_docker" in text.split("markers")[1]
    assert pytest.mark.requires_docker is not None


def test_harness_reachable_run_tests_carry_the_marker():
    def harness_bound(path):
        text = path.read_text(encoding="utf-8")
        return "s02_harness" in text or "owned_pg" in text

    marked = [p for p in sorted((ROOT / "tests" / "runs").glob("test_*.py")) if harness_bound(p)]
    assert len(marked) >= 10
    for path in marked:
        assert "pytestmark = pytest.mark.requires_docker" in path.read_text(encoding="utf-8")
