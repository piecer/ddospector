"""The S02 intake reports files, never a historical disposition or authority to run."""

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def doctor(*args):
    return subprocess.run(
        [sys.executable, "-B", "-S", "-m", "tools.doctor", *args],
        cwd=ROOT,
        capture_output=True,
        timeout=5,
        env={"PATH": "", "LANG": "C.UTF-8"},
    )


def test_absent_original_is_not_a_local_tool_check(tmp_path):
    missing = tmp_path / "S02"
    (tmp_path / "state.json").write_text("{}")
    result = doctor("--s02-inputs", missing)
    assert result.returncode == 2
    assert not result.stderr and b"chromium" not in result.stdout
    report = json.loads(result.stdout)
    assert report["inventory"] == "BLOCKED"
    assert report["root"] == "MISSING"
    assert not missing.exists()


FILES = (
    "correction2-input/adjudication.json",
    "correction2-input/backend-report.json",
    "correction2-evidence/owned.patch",
    "correction2-evidence/report.json",
)


@pytest.fixture
def archive(tmp_path):
    root = tmp_path / "S02"
    for name in FILES:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        # Opaque bytes, deliberately not authentic receipts or even valid JSON.
        path.write_bytes(b"PRIVATE-TEST-ONLY:" + name.encode() + b"\r\n")
    return root


def test_named_files_only_never_grant_approval(archive):
    (archive / "unrelated").symlink_to(archive)
    result = doctor("--s02-inputs", archive)
    assert result.returncode == 0 and not result.stderr
    assert os.fsencode(archive) not in result.stdout and b"PRIVATE-TEST-ONLY" not in result.stdout
    report = json.loads(result.stdout)
    assert report["inventory"] == "INDEXED_ONLY"
    assert report["root"] == "FOUND"
    assert report["r01_decision"] == report["w2_authority"] == "NOT_ASSESSED"
    assert set(report["files"]) == set(FILES)
    for name in FILES:
        content = b"PRIVATE-TEST-ONLY:" + name.encode() + b"\r\n"
        assert (archive / name).read_bytes() == content
        assert report["files"][name] == {
            "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest(),
        }


@pytest.mark.parametrize("name", FILES)
def test_partial_archive_identifies_the_missing_file(archive, name):
    (archive / name).unlink()
    result = doctor("--s02-inputs", archive)
    assert result.returncode == 2
    report = json.loads(result.stdout)
    assert report["inventory"] == "BLOCKED" and report["root"] == "FOUND"
    assert report["files"][name] == {"error": "MISSING"}
    assert {f for f, item in report["files"].items() if "sha256" in item} == set(FILES) - {name}


@pytest.mark.parametrize("group", ["correction2-input", "correction2-evidence"])
def test_missing_group_preserves_the_other_group(archive, group):
    (archive / group).rename(archive / "unrelated")
    result = doctor("--s02-inputs", archive)
    assert result.returncode == 2 and not result.stderr
    report = json.loads(result.stdout)
    assert report["inventory"] == "BLOCKED" and report["root"] == "FOUND"
    assert set(report["files"]) == set(FILES)
    for name in FILES:
        if name.startswith(group + "/"):
            assert report["files"][name] == {"error": "MISSING"}
        else:
            content = (archive / name).read_bytes()
            assert report["files"][name] == {
                "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest(),
            }


def test_exactly_eight_mib_is_indexed_through_the_last_byte(archive):
    content = bytes(8 * 1024**2 - 1) + b"!"
    (archive / FILES[2]).write_bytes(content)
    result = doctor("--s02-inputs", archive)
    assert result.returncode == 0 and not result.stderr
    report = json.loads(result.stdout)
    assert report["inventory"] == "INDEXED_ONLY"
    assert report["files"][FILES[2]] == {
        "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest(),
    }


@pytest.mark.parametrize("kind", ["symlink", "hardlink", "fifo", "directory", "empty", "large"])
def test_ineligible_entry_does_not_supply_a_hash(archive, kind):
    target = archive / FILES[0]
    target.unlink()
    if kind == "symlink":
        target.symlink_to(archive / FILES[1])
    elif kind == "hardlink":
        target.hardlink_to(archive / FILES[1])
    elif kind == "fifo":
        os.mkfifo(target)
    elif kind == "directory":
        target.mkdir()
    else:
        with target.open("xb") as handle:
            if kind == "large":
                handle.truncate(8 * 1024**2 + 1)
    result = doctor("--s02-inputs", archive)
    assert result.returncode == 2 and not result.stderr
    assert json.loads(result.stdout)["files"][FILES[0]] == {"error": "REFUSED"}


def test_file_replaced_during_read_is_not_indexed(archive, monkeypatch):
    from tools import s02_review_inputs as review

    original = archive / FILES[0]
    replacement = archive / "replacement"
    replacement.write_bytes(original.read_bytes())
    real_open = open

    def replacing_open(*args, **kwargs):
        replacement.replace(original)
        return real_open(*args, **kwargs)

    monkeypatch.setattr(review, "open", replacing_open, raising=False)
    with review.directory(original.parent) as folder, pytest.raises(ValueError, match="changed"):
        review.fingerprint(folder, original.name)


def test_directory_links_and_parent_traversal_are_not_followed(archive):
    alias = archive.parent / "alias"
    alias.symlink_to(archive.parent)
    for path in (alias / "S02", archive / ".." / "S02", "relative"):
        result = doctor("--s02-inputs", path)
        assert result.returncode == 2 and json.loads(result.stdout)["root"] == "REFUSED"
    group = archive / "correction2-input"
    group.rename(archive / "copy")
    group.symlink_to(archive / "copy")
    result = doctor("--s02-inputs", archive)
    assert result.returncode == 2
    assert json.loads(result.stdout)["files"][FILES[0]] == {"error": "REFUSED"}


def test_standalone_and_doctor_index_the_same_bytes(archive):
    # No checkout imports, installed dependencies, or commands from the archive.
    script = ROOT / "tools/s02_review_inputs.py"
    (archive / "json.py").write_text("raise RuntimeError('archive import')")
    target = archive / "correction2-evidence/owned.patch"
    before = doctor("--s02-inputs", archive)
    target.write_bytes(target.read_bytes().rstrip(b"\r\n"))
    standalone = subprocess.run(
        [sys.executable, "-I", "-B", "-S", script, archive],
        cwd=archive, env={"PATH": ""}, capture_output=True, timeout=5,
    )
    assert standalone.returncode == 0 and not standalone.stderr
    assert standalone.stdout == doctor("--s02-inputs", archive).stdout != before.stdout


def test_inventory_is_anchored_to_the_frozen_postimage_not_an_adoption_claim(archive):
    docs = ROOT / "docs/stages"
    contract = (docs / "S02_RUNS.md").read_bytes()
    digest = hashlib.sha256(contract).hexdigest()
    assert digest == "9de2bdd662227fef9d8a6538bb7e366f19b381db21e3c81ae4225844b4fe08c2"
    for name in ("S02_I0_SUPERVISED_HANDOFF.md", "S02_I0_STDERR_AMENDMENT.md"):
        assert f"`{digest}`" in (docs / name).read_text(encoding="utf-8")
    assert json.loads(doctor("--s02-inputs", archive).stdout)["expected_postimage_sha256"] == digest


def test_doctor_does_not_ignore_unknown_or_ambiguous_selection(archive):
    for args in (("--s02-in", archive), ("--s02-inputs", archive) * 2):
        result = doctor(*args)
        assert result.returncode == 2 and not result.stdout
