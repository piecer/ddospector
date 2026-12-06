"""Doctor reports prerequisite state only: it never installs and never counts absence as a failure.

An absent prerequisite is BLOCKED, reported separately from a product failure.
"""

from pathlib import Path

from tools import blockage, doctor

ROOT = Path(__file__).resolve().parents[2]


def faker(mapping):
    return lambda name, path=None: mapping.get(name)


def test_doctor_executes_nothing_when_it_inspects():
    def forbidden(*args, **kwargs):
        raise AssertionError("doctor must not execute commands")

    results = doctor.inspect(
        which=faker({}),
        env={"HOME": "/home/new-machine"},
        versions={},
        home=Path("/home/new-machine/.cache/ms-playwright"),
        probe=forbidden,
    )
    assert len(results) == len(doctor.CHECKS)
    assert not hasattr(doctor, "subprocess")


def test_absent_prerequisites_report_blocked_with_install_hint():
    results = doctor.inspect(
        which=faker({}),
        env={"HOME": "/home/new-machine"},
        versions={},
        home=Path("/home/new-machine/.cache/ms-playwright"),
        probe=lambda *a, **k: None,
    )
    statuses = {r["name"]: r["status"] for r in results}
    assert statuses["uv"] == blockage.BLOCKED
    assert statuses["node"] == blockage.BLOCKED
    assert statuses["container_runtime"] == blockage.BLOCKED
    assert statuses["chromium"] == blockage.BLOCKED
    assert all(r["hint"] for r in results if r["status"] == blockage.BLOCKED)
    assert doctor.exit_code(results) == 2


def test_present_prerequisites_report_ok(tmp_path):
    browsers = tmp_path / "chromium-1163"
    browsers.mkdir()
    mapping = {
        "uv": "/usr/bin/uv",
        "node": "/usr/bin/node",
        "npm": "/usr/bin/npm",
        "docker": "/usr/bin/docker",
    }
    results = doctor.inspect(
        which=faker(mapping),
        env={"HOME": str(tmp_path)},
        versions={"node": "v22.23.1", "container_runtime": "docker"},
        home=browsers.parent,
        probe=lambda *a, **k: None,
    )
    assert all(r["status"] == doctor.OK for r in results)
    assert doctor.exit_code(results) == 0
    rendered = doctor.render(results)
    assert "does not install" in rendered


def test_container_runtime_accepts_podman_and_reports_which_one():
    mapping = {
        "uv": "/usr/bin/uv",
        "node": "/usr/bin/node",
        "npm": "/usr/bin/npm",
        "podman": "/usr/bin/podman",
    }
    results = doctor.inspect(
        which=faker(mapping),
        env={"HOME": "/home/new-machine"},
        versions={},
        home=Path("/home/new-machine/.cache/ms-playwright"),
        probe=lambda *a, **k: None,
    )
    runtime = next(r for r in results if r["name"] == "container_runtime")
    assert runtime["status"] == doctor.OK
    assert "podman" in runtime["detail"]


def test_path_tools_are_read_from_the_caller_environment_not_the_sanitized_path():
    def fake(name, path=None):
        if name == "uv" and path == "/home/dev/.local/bin":
            return "/home/dev/.local/bin/uv"
        return None

    results = doctor.inspect(
        which=fake,
        env={"PATH": "/home/dev/.local/bin", "HOME": "/home/dev"},
        versions={"uv": "0.5.4"},
        home=Path("/home/dev/.cache/ms-playwright"),
        probe=lambda *a, **k: None,
    )
    uv = next(r for r in results if r["name"] == "uv")
    assert uv["status"] == doctor.OK
    assert uv["detail"] == "0.5.4"
    runtime = next(r for r in results if r["name"] == "container_runtime")
    assert runtime["status"] == blockage.BLOCKED


def test_make_doctor_target_runs_the_doctor_without_installing():
    import subprocess

    result = subprocess.run(
        ["/usr/bin/make", "--no-print-directory", "--dry-run", "doctor"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=5,
        env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
    )
    assert result.returncode == 0
    assert "tools.doctor" in result.stdout
    assert "install" not in result.stdout.lower()
