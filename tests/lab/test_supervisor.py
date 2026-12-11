"""Real local child crash tests; no network, device, or LIVE authority."""

import contextlib
import json
import os
import select
import signal
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from test_guardian import (
    HASHES,
    cleanup,
    guardian_refusal,
    identity,
    launch,
    process_state,
    write_json,
)

from aiddos.lab import supervisor


def test_guardian_crash_does_not_leave_its_owned_target_running(tmp_path):
    # The new entry point adds a separate supervisor around the same real Guardian.
    item = launch(
        tmp_path,
        "import signal,time; signal.signal(signal.SIGTERM, lambda *_: None); "
        "print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor",
    )
    try:
        children = Path(f"/proc/{item.guardian.pid}/task/{item.guardian.pid}/children")
        guardian_pid, = map(int, children.read_text().split())
        os.kill(guardian_pid, signal.SIGKILL)
        try:
            result = item.target.wait(timeout=2)
        except subprocess.TimeoutExpired:
            raise AssertionError("Guardian crash left its owned target running") from None
        assert result == -signal.SIGKILL
        _, stderr = item.guardian.communicate(timeout=5)
        assert item.guardian.returncode == 75
        assert stderr == "REFUSED: SUPERVISION_UNCERTAIN\n"
    finally:
        cleanup(item)


def test_retained_claim_blocks_restart_before_ready_or_target_release(tmp_path):
    retained = b"incomplete prior supervisor claim\n"
    claim = tmp_path / "supervisor-claim.json"
    claim.write_bytes(retained)
    claim.chmod(0o600)
    item = launch(
        tmp_path, "print('ACTIVE', flush=True)",
        entrypoint="ddospector.lab.supervisor", expect_ready=False,
    )
    try:
        guardian_refusal(item, "SUPERVISOR_ALREADY_USED")
        assert process_state(item.target.pid) == "T"
        assert claim.read_bytes() == retained
        assert not (tmp_path / "supervisor-receipt.json").exists()
    finally:
        cleanup(item)


def child_pidfd(item):
    children = Path(f"/proc/{item.guardian.pid}/task/{item.guardian.pid}/children")
    pid, = map(int, children.read_text().split())
    return os.pidfd_open(pid)


def test_control_is_rechecked_at_release_linearization_point(monkeypatch):
    target, target_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    child, child_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    control, control_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    release, release_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    ready_read, ready = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    inner_ready, inner_ready_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    inner_release_read, inner_release = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    original = supervisor.guardian._release_event

    def release_with_concurrent_stop(fd, buffer):
        trigger, updated = original(fd, buffer)
        if trigger == "RELEASED":
            os.write(control_write, b"STOP\n")
        return trigger, updated

    monkeypatch.setattr(supervisor.guardian, "_release_event", release_with_concurrent_stop)
    os.write(inner_ready_write, b"READY\n")
    os.close(inner_ready_write)
    os.write(release_write, b"GO\n")
    os.close(release_write)
    try:
        trigger, published, released = supervisor._monitor(
            {"deadline_monotonic_ns": time.monotonic_ns() + 1_000_000_000},
            target, child, control, release, ready, inner_ready, inner_release,
        )
        assert (trigger, published, released) == ("STOP_REQUESTED", True, False)
        assert os.read(ready_read, 6) == b"READY\n"
        with pytest.raises(BlockingIOError):
            os.read(inner_release_read, 3)
    finally:
        for fd in (target, target_write, child, child_write, control, control_write,
                   release, ready_read, ready, inner_ready, inner_release_read, inner_release):
            with contextlib.suppress(OSError):
                os.close(fd)


def test_post_admission_settle_error_records_uncertainty_and_exit_75(tmp_path, monkeypatch):
    target = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import os,signal; print('CREATED', flush=True); "
            "os.kill(os.getpid(), signal.SIGSTOP); print('ACTIVE', flush=True)",
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert target.stdout is not None
    assert target.stdout.readline() == "CREATED\n"
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and process_state(target.pid) != "T":
        time.sleep(0.01)
    assert process_state(target.pid) == "T"
    claim = {
        "schema_version": 2,
        "kind": "BASELINE_SESSION_CLAIM",
        **HASHES,
        "budget": {
            "max_attempts": 1,
            "min_interval_ms": 1000,
            "concurrency": 1,
            "request_timeout_ms": 1000,
            "overall_timeout_ms": 5000,
            "retries": 0,
        },
    }
    write_json(tmp_path / "baseline-claim.json", claim)
    state = os.stat(tmp_path)
    spec = {
        "schema_version": 1,
        **HASHES,
        "state": {"st_dev": state.st_dev, "st_ino": state.st_ino},
        "target": identity(target.pid),
        "deadline_monotonic_ns": time.monotonic_ns() + 5_000_000_000,
        "term_grace_ms": 100,
    }
    spec_path = tmp_path / "guardian-spec.json"
    write_json(spec_path, spec)
    spec_fd = os.open(spec_path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    state_fd = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    pidfd = os.pidfd_open(target.pid)
    control, control_write = os.pipe2(os.O_CLOEXEC)
    release, release_write = os.pipe2(os.O_CLOEXEC)
    ready_read, ready = os.pipe2(os.O_CLOEXEC)
    os.write(release_write, b"GO\n")
    os.close(release_write)

    def fail_after_reap(child, child_fd):
        child.wait(timeout=2)
        raise OSError("synthetic post-admission reap observation failure")

    monkeypatch.setattr(supervisor, "_settle_child", fail_after_reap)
    try:
        with pytest.raises(supervisor.guardian.GuardianError) as failure:
            supervisor.run(spec_fd, pidfd, control, release, ready, state_fd)
        assert failure.value.code == "SUPERVISION_UNCERTAIN"
        value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
        assert value["cleanup_uncertain"] is True
        assert value["guardian_returncode"] is None
        assert value["target_stopped"] is True
    finally:
        for fd in (spec_fd, state_fd, pidfd, control, control_write, release,
                   ready_read, ready):
            with contextlib.suppress(OSError):
                os.close(fd)
        if target.poll() is None:
            target.kill()
        target.communicate(timeout=5)


@pytest.mark.parametrize("released", [False, True])
def test_supervisor_death_is_detected_by_guardian_private_control_eof(tmp_path, released):
    item = launch(
        tmp_path,
        "import signal,time; signal.signal(signal.SIGTERM, lambda *_: None); "
        "print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor", auto_release=released,
    )
    fd = child_pidfd(item)
    try:
        item.guardian.kill()
        item.guardian.communicate(timeout=5)
        assert item.target.wait(timeout=2) == -signal.SIGKILL
        assert select.select([fd], [], [], 2)[0] == [fd]
        value = json.loads((tmp_path / "guardian-receipt.json").read_bytes())
        assert value["trigger"] == "CONTROL_LOST"
        assert value["stopped"] is True
        assert (tmp_path / "supervisor-claim.json").exists()
        assert not (tmp_path / "supervisor-receipt.json").exists()
    finally:
        os.close(fd)
        cleanup(item)


def test_stopped_guardian_cannot_disable_supervisor_deadline(tmp_path):
    item = launch(
        tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor",
        deadline_ns=time.monotonic_ns() + 700_000_000,
    )
    fd = child_pidfd(item)
    try:
        signal.pidfd_send_signal(fd, signal.SIGSTOP)
        assert item.target.wait(timeout=2) == -signal.SIGTERM
        _, stderr = item.guardian.communicate(timeout=4)
        assert item.guardian.returncode == 75
        assert stderr == "REFUSED: SUPERVISION_UNCERTAIN\n"
        value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
        assert value["trigger"] == "DEADLINE"
        assert value["target_stopped"] is True
        assert value["guardian_forced_stop"] is True
        assert value["guardian_returncode"] == -signal.SIGKILL
    finally:
        os.close(fd)
        cleanup(item)


@pytest.mark.parametrize("frame,trigger", [(b"STOP\n", "STOP_REQUESTED"),
                                         (b"BAD\n", "CONTROL_INVALID"),
                                         (None, "CONTROL_LOST")])
def test_controller_control_reaches_supervisor_and_both_children_exit(tmp_path, frame, trigger):
    item = launch(
        tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor",
    )
    try:
        if frame is None:
            os.close(item.control_write)
            item.control_write = None
        else:
            os.write(item.control_write, frame)
        stdout, stderr = item.guardian.communicate(timeout=5)
        assert item.guardian.returncode == 0, (stdout, stderr)
        assert item.target.wait(timeout=2) == -signal.SIGTERM
        value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
        assert value["trigger"] == trigger
        assert value["target_stopped"] is True
        assert value["cleanup_uncertain"] is False
        assert value["guardian_returncode"] == 0
    finally:
        cleanup(item)


def test_natural_exit_is_not_reported_as_supervisor_stop(tmp_path):
    item = launch(
        tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(0.05)",
        entrypoint="ddospector.lab.supervisor",
    )
    try:
        stdout, stderr = item.guardian.communicate(timeout=5)
        assert item.guardian.returncode == 0, (stdout, stderr)
        assert item.target.wait(timeout=2) == 0
        value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
        assert value["trigger"] == "TARGET_EXITED"
        assert value["signals"] == []
        assert value["cleanup_uncertain"] is False
        assert (tmp_path / "supervisor-receipt.json").stat().st_mode & 0o777 == 0o600
    finally:
        cleanup(item)


@pytest.mark.parametrize("frame", [b"GO\nX", b"GO", b""])
def test_invalid_release_never_activates_target(tmp_path, frame):
    item = launch(
        tmp_path, "print('ACTIVE', flush=True)", entrypoint="ddospector.lab.supervisor",
        auto_release=False,
    )
    try:
        os.write(item.release_write, frame)
        os.close(item.release_write)
        item.release_write = None
        stdout, stderr = item.guardian.communicate(timeout=5)
        assert item.guardian.returncode == 0, (stdout, stderr)
        assert item.target.wait(timeout=2) == -signal.SIGKILL
        assert item.target.stdout.read() == ""
        value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
        assert value["release_forwarded"] is False
        assert value["trigger"] == ("RELEASE_INVALID" if frame == b"GO\nX" else "RELEASE_LOST")
    finally:
        cleanup(item)


@pytest.mark.parametrize("update,code", [
    ({"target_update": {"start_ticks": "1"}}, "INVALID_TARGET"),
    ({"state_update": {"st_ino": 1}}, "INVALID_STATE_DIRECTORY"),
    ({"claim_update": {"authority_sha256": "3" * 64}}, "INVALID_CLAIM"),
    ({"pipe_case": "ready_is_control_write"}, "INVALID_PIPE_BINDING"),
    ({"spec_update": {"schema_version": True}}, "INVALID_SPEC"),
])
def test_invalid_binding_refuses_without_claim_or_process_signal(tmp_path, update, code):
    item = launch(
        tmp_path, "print('ACTIVE', flush=True)", entrypoint="ddospector.lab.supervisor",
        expect_ready=False, **update,
    )
    try:
        guardian_refusal(item, code)
        assert process_state(item.target.pid) == "T"
        assert not (tmp_path / "supervisor-claim.json").exists()
        assert not (tmp_path / "supervisor-receipt.json").exists()
    finally:
        cleanup(item)


def test_receipt_collision_preserves_evidence_but_does_not_prevent_stop(tmp_path):
    item = launch(
        tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor",
    )
    retained = b"previous evidence\n"
    try:
        path = tmp_path / "supervisor-receipt.json"
        path.write_bytes(retained)
        path.chmod(0o600)
        os.close(item.control_write)
        item.control_write = None
        _, stderr = item.guardian.communicate(timeout=5)
        assert item.guardian.returncode == 75
        assert stderr == "REFUSED: SUPERVISOR_RECORD_ERROR\n"
        assert item.target.wait(timeout=2) == -signal.SIGTERM
        assert path.read_bytes() == retained
    finally:
        cleanup(item)


def test_stopped_supervisor_cannot_disable_guardian_deadline(tmp_path):
    item = launch(
        tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor",
        deadline_ns=time.monotonic_ns() + 700_000_000,
    )
    try:
        item.guardian.send_signal(signal.SIGSTOP)
        assert item.target.wait(timeout=2) == -signal.SIGTERM
    finally:
        item.guardian.send_signal(signal.SIGCONT)
        item.guardian.communicate(timeout=5)
        cleanup(item)
    value = json.loads((tmp_path / "guardian-receipt.json").read_bytes())
    assert value["trigger"] == "DEADLINE"
    assert value["stopped"] is True


def caller_inputs(tmp_path, target_code, *, grace_ms=100):
    """Caller-held descriptors for an in-process run; no process is spawned here."""
    wrapped = (
        "import os,signal; print('CREATED', flush=True); "
        "os.kill(os.getpid(), signal.SIGSTOP); " + target_code
    )
    target = subprocess.Popen(
        [sys.executable, "-c", wrapped], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    assert target.stdout is not None
    assert target.stdout.readline() == "CREATED\n"
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and process_state(target.pid) != "T":
        time.sleep(0.01)
    assert process_state(target.pid) == "T"
    claim = {
        "schema_version": 2, "kind": "BASELINE_SESSION_CLAIM", **HASHES,
        "budget": {
            "max_attempts": 1, "min_interval_ms": 1000, "concurrency": 1,
            "request_timeout_ms": 1000, "overall_timeout_ms": 5000, "retries": 0,
        },
    }
    write_json(tmp_path / "baseline-claim.json", claim)
    state = os.stat(tmp_path)
    spec = {
        "schema_version": 1, **HASHES,
        "state": {"st_dev": state.st_dev, "st_ino": state.st_ino},
        "target": identity(target.pid),
        "deadline_monotonic_ns": time.monotonic_ns() + 5_000_000_000,
        "term_grace_ms": grace_ms,
    }
    write_json(tmp_path / "guardian-spec.json", spec)
    fds = {
        "spec_fd": os.open(tmp_path / "guardian-spec.json",
                           os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW),
        "state_fd": os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC),
        "pidfd": os.pidfd_open(target.pid),
    }
    for name in ("control", "release", "ready"):
        read, write = os.pipe2(os.O_CLOEXEC)
        fds[f"{name}_read"], fds[f"{name}_write"] = read, write
    return SimpleNamespace(target=target, fds=fds)


def pipe_inodes(pid):
    inodes = set()
    for entry in os.listdir(f"/proc/{pid}/fd"):
        try:
            target = os.readlink(f"/proc/{pid}/fd/{entry}")
        except OSError:
            continue
        if target.startswith("pipe:["):
            inodes.add(int(target[6:-1]))
    return inodes


def test_guardian_receives_only_private_pipes_and_handed_inputs(tmp_path):
    # Contract 3: Guardian inherits no external controller pipe end, and the caller
    # keeps the sole external control writer.
    item = launch(
        tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(30)",
        entrypoint="ddospector.lab.supervisor", auto_release=False,
    )
    try:
        supervisor_pid = item.guardian.pid
        child_pid, = map(
            int,
            Path(f"/proc/{supervisor_pid}/task/{supervisor_pid}/children").read_text().split(),
        )
        caller_control = os.stat(f"/proc/self/fd/{item.control_write}").st_ino
        caller_release = os.stat(f"/proc/self/fd/{item.release_write}").st_ino
        supervisor_pipes = pipe_inodes(supervisor_pid)
        child_pipes = pipe_inodes(child_pid)
        assert caller_control in supervisor_pipes
        assert caller_release in supervisor_pipes
        # Neither process holds any end of the caller's controller pipes: the caller is
        # the sole external control writer, and Guardian was handed only private pipes.
        assert child_pipes.isdisjoint({caller_control, caller_release})
        assert child_pipes <= supervisor_pipes
        # The child keeps the private control and release ends it was handed; its private
        # ready end was already retired once, which produced the EOF launch observed.
        assert len(child_pipes) == 2
        assert len(os.listdir(f"/proc/{child_pid}/fd")) == 8
    finally:
        cleanup(item)


def test_supervisor_retires_each_descriptor_it_owns_exactly_once(tmp_path, monkeypatch):
    # Contract 4 and 7: publishing retires the ready write end exactly once so the
    # caller sees EOF, and no descriptor is retired twice, because a second close can
    # hit a number that was reused by another open.
    item = caller_inputs(tmp_path, "import time; print('ACTIVE', flush=True)")
    fds = item.fds
    # The caller retires its own writer copy before the run so the release frame is
    # exact; every close recorded after this point belongs to the supervisor.
    os.write(fds["release_write"], b"GO\n")
    os.close(fds["release_write"])
    closes = []
    real_close = os.close

    def counting_close(fd):
        try:
            current = os.readlink(f"/proc/self/fd/{fd}")
        except OSError:
            current = "<already retired>"
        closes.append((fd, current))
        return real_close(fd)

    monkeypatch.setattr(os, "close", counting_close)
    handed = {fds["spec_fd"], fds["state_fd"], fds["pidfd"],
             fds["control_read"], fds["release_read"], fds["ready_read"]}
    try:
        assert supervisor.run(fds["spec_fd"], fds["pidfd"], fds["control_read"],
                              fds["release_read"], fds["ready_write"], fds["state_fd"]) == 0
        during = list(closes)
    finally:
        monkeypatch.undo()
        for fd in fds.values():
            with contextlib.suppress(OSError):
                os.close(fd)
        if item.target.poll() is None:
            item.target.kill()
        item.target.communicate(timeout=5)
    assert all(current != "<already retired>" for _, current in during)
    assert len(during) == len(set(during))
    assert set(fd for fd, _ in during).isdisjoint(handed)
    assert fds["ready_write"] in set(fd for fd, _ in during)
    assert item.target.wait(timeout=2) == 0
    value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
    assert value["trigger"] == "TARGET_EXITED"
    assert value["signals"] == []
    assert value["cleanup_uncertain"] is False


def test_post_admission_failure_before_spawn_still_records_uncertainty(tmp_path, monkeypatch):
    # A post-admission runtime failure keeps the consumed claim, still attempts the
    # stop, and is recorded as uncertainty rather than success (exit 75, not 78).
    item = caller_inputs(tmp_path, "import time; print('ACTIVE', flush=True); time.sleep(30)")
    fds = item.fds

    class FailingOs:
        def __init__(self, real):
            self._real = real

        def __getattr__(self, name):
            return getattr(self._real, name)

        def pipe2(self, flags):
            raise OSError("synthetic post-admission descriptor failure")

    monkeypatch.setattr(supervisor, "os", FailingOs(os))
    try:
        with pytest.raises(supervisor.guardian.GuardianError) as failure:
            supervisor.run(fds["spec_fd"], fds["pidfd"], fds["control_read"],
                           fds["release_read"], fds["ready_write"], fds["state_fd"])
        assert failure.value.code == "SUPERVISION_UNCERTAIN"
        assert failure.value.exit_code == 75
        claim = tmp_path / "supervisor-claim.json"
        assert claim.stat().st_mode & 0o777 == 0o600
        assert json.loads(claim.read_bytes())["kind"] == "GUARDIAN_SUPERVISOR_CLAIM"
        # The target was never released, so the pending TERM could not be delivered and
        # the original grace expired into KILL; the stop attempt is still recorded.
        assert item.target.wait(timeout=2) == -signal.SIGKILL
        value = json.loads((tmp_path / "supervisor-receipt.json").read_bytes())
        assert value["trigger"] == "SUPERVISOR_ERROR"
        assert value["ready_published"] is False
        assert value["release_forwarded"] is False
        assert value["target_stopped"] is True
        assert value["signals"] == ["SIGTERM", "SIGKILL"]
        assert value["cleanup_uncertain"] is True
    finally:
        for fd in fds.values():
            with contextlib.suppress(OSError):
                os.close(fd)
        if item.target.poll() is None:
            item.target.kill()
        item.target.communicate(timeout=5)