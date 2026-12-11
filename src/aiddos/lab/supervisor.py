"""Mutual local Guardian supervision; never restart or respawn a target.

The caller supplies one stopped, owned target. Guardian watches this process's
private control pipe; this process watches Guardian's pidfd and the caller pipe.
Neither process is a security boundary against a hostile same-UID caller.
"""

import argparse
import json
import os
import select
import signal
import subprocess
import sys
import time
from contextlib import suppress

from aiddos.lab import guardian

_EVENTS = select.POLLIN | select.POLLHUP | select.POLLERR


def _record(fd, leaf, value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode() + b"\n"
    if len(raw) > guardian.MAX_DOCUMENT_BYTES:
        raise guardian.GuardianError("SUPERVISOR_RECORD_ERROR", 75)
    output = None
    try:
        output = os.open(leaf, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                         | os.O_CLOEXEC, 0o600, dir_fd=fd)
        offset = 0
        while offset < len(raw):
            count = os.write(output, raw[offset:])
            if count <= 0:
                raise OSError()
            offset += count
        os.fsync(output)
        retiring, output = output, None
        os.close(retiring)
        os.fsync(fd)
    except FileExistsError:
        if leaf == "supervisor-claim.json":
            raise guardian.GuardianError("SUPERVISOR_ALREADY_USED") from None
        raise guardian.GuardianError("SUPERVISOR_RECORD_ERROR", 75) from None
    except OSError:
        raise guardian.GuardianError("SUPERVISOR_RECORD_ERROR", 75) from None
    finally:
        if output is not None:
            with suppress(OSError):
                os.close(output)


def _monitor(spec, target, child, control, release, ready, inner_ready, inner_release):
    poller = select.poll()
    for fd in (target, child, control, release, inner_ready):
        poller.register(fd, _EVENTS)
    control_buffer = release_buffer = ready_buffer = b""
    published = released = False
    ready_retired = False
    try:
        while True:
            events = dict(poller.poll(guardian._timeout(spec["deadline_monotonic_ns"])))
            if target in events:
                return "TARGET_EXITED", published, released
            if child in events:
                return "GUARDIAN_EXITED", published, released
            if time.monotonic_ns() >= spec["deadline_monotonic_ns"]:
                return "DEADLINE", published, released
            if control in events:
                trigger, control_buffer = guardian._control_event(control, control_buffer)
                if trigger:
                    return trigger, published, released
            if not published and inner_ready in events:
                part = os.read(inner_ready, 7 - len(ready_buffer))
                ready_buffer += part
                if len(ready_buffer) > 6 or not b"READY\n".startswith(ready_buffer):
                    return "GUARDIAN_READY_INVALID", published, released
                if not part:
                    if ready_buffer != b"READY\n":
                        return "GUARDIAN_READY_INVALID", published, released
                    # Public readiness is one-shot: exact frame followed by EOF.
                    # _publish_ready retires this descriptor exactly once, so it must
                    # not be closed a second time here.
                    ready_retired = True
                    try:
                        guardian._publish_ready(ready)
                    except guardian.GuardianError:
                        return "READY_IO_ERROR", published, released
                    published = True
                    poller.unregister(inner_ready)
            if not released and release in events:
                trigger, release_buffer = guardian._release_event(release, release_buffer)
                if trigger and trigger != "RELEASED":
                    return trigger, published, released
                if trigger == "RELEASED" and published:
                    # This zero-time poll is the release linearization point.
                    immediate = dict(poller.poll(0))
                    if target in immediate:
                        return "TARGET_EXITED", published, released
                    if child in immediate:
                        return "GUARDIAN_EXITED", published, released
                    if time.monotonic_ns() >= spec["deadline_monotonic_ns"]:
                        return "DEADLINE", published, released
                    if control in immediate:
                        control_trigger, control_buffer = guardian._control_event(
                            control, control_buffer,
                        )
                        if control_trigger:
                            return control_trigger, published, released
                    if control_buffer:
                        return "CONTROL_INVALID", published, released
                    if os.write(inner_release, b"GO\n") != 3:
                        return "RELEASE_IO_ERROR", published, released
                    # EOF is required by Guardian. Caller retires this FD exactly once.
                    return "FORWARDED", published, True
    finally:
        if not ready_retired:
            with suppress(OSError):
                os.close(ready)


def _after_release(spec, target, child, control):
    poller = select.poll()
    for fd in (target, child, control):
        poller.register(fd, _EVENTS)
    buffer = b""
    while True:
        events = dict(poller.poll(guardian._timeout(spec["deadline_monotonic_ns"])))
        if target in events:
            return "TARGET_EXITED"
        if child in events:
            return "GUARDIAN_EXITED"
        if time.monotonic_ns() >= spec["deadline_monotonic_ns"]:
            return "DEADLINE"
        if control in events:
            trigger, buffer = guardian._control_event(control, buffer)
            if trigger:
                return trigger


def _settle_child(child, pidfd):
    try:
        return child.wait(timeout=1), False
    except subprocess.TimeoutExpired:
        # Only the child spawned here is signalled; never rediscover a process.
        if pidfd is None:
            child.kill()
        else:
            with suppress(ProcessLookupError):
                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
        try:
            return child.wait(timeout=1), True
        except subprocess.TimeoutExpired:
            return None, True


def run(spec_fd, target_pidfd, control_fd, release_fd, ready_fd, state_dir_fd):
    """Supervise one stopped target through a newly spawned private Guardian."""
    spec = guardian._spec(spec_fd)
    guardian._private_directory(state_dir_fd, spec["state"])
    guardian._claim(state_dir_fd, spec)
    identities = {
        guardian._pipe(control_fd, os.O_RDONLY, "INVALID_CONTROL", nonblocking=True),
        guardian._pipe(release_fd, os.O_RDONLY, "INVALID_RELEASE", nonblocking=True),
        guardian._pipe(ready_fd, os.O_WRONLY, "READY_IO_ERROR", nonblocking=True),
    }
    if len(identities) != 3:
        raise guardian.GuardianError("INVALID_PIPE_BINDING")
    guardian._target(spec, target_pidfd)
    # Presence consumes this root even after a crash or a partial durable write.
    _record(state_dir_fd, "supervisor-claim.json", {
        "schema_version": 1, "kind": "GUARDIAN_SUPERVISOR_CLAIM",
        "profile_sha256": spec["profile_sha256"],
        "authority_sha256": spec["authority_sha256"],
        "state": spec["state"], "target": spec["target"],
        "deadline_monotonic_ns": spec["deadline_monotonic_ns"],
        "term_grace_ms": spec["term_grace_ms"],
    })
    owned = set()
    child = None
    child_fd = None
    child_code = None
    forced = False
    published = released = False
    trigger = "SUPERVISOR_ERROR"
    signals = []
    stopped = False
    try:
        inner_control, control_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        owned.update((inner_control, control_write))
        inner_release, release_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        owned.update((inner_release, release_write))
        ready_read, inner_ready = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        owned.update((ready_read, inner_ready))
        inherited = (spec_fd, target_pidfd, inner_control, inner_release, inner_ready, state_dir_fd)
        argv = [sys.executable, "-I", "-B", "-m", "ddospector.lab.guardian"]
        for name, fd in zip(("spec", "target-pid", "control", "release", "ready", "state-dir"),
                            inherited, strict=True):
            flag = "--target-pidfd" if name == "target-pid" else f"--{name}-fd"
            argv.extend((flag, str(fd)))
        child = subprocess.Popen(
            argv, pass_fds=inherited, close_fds=True, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={"PATH": os.defpath, "LANG": "C.UTF-8"},
        )
        child_fd = os.pidfd_open(child.pid)
        owned.add(child_fd)
        for fd in (inner_control, inner_release, inner_ready):
            owned.remove(fd)
            os.close(fd)
        trigger, published, released = _monitor(
            spec, target_pidfd, child_fd, control_fd, release_fd, ready_fd,
            ready_read, release_write,
        )
        owned.remove(release_write)
        os.close(release_write)
        if trigger == "FORWARDED":
            trigger = _after_release(spec, target_pidfd, child_fd, control_fd)
    except Exception:
        trigger = "SUPERVISOR_ERROR"
    finally:
        # Closing the sole private writer wakes Guardian even if the caller is gone.
        # Stop target before waiting for Guardian, which itself may be stopped/dead.
        cleanup_failed = False
        try:
            already_exited = guardian._ready(target_pidfd, 0)
        except Exception:
            already_exited = False
            cleanup_failed = True
        if already_exited:
            stopped = True
        else:
            try:
                signals, stopped = guardian._stop(target_pidfd, spec["term_grace_ms"])
            except Exception:
                stopped = False
                cleanup_failed = True
        for fd in tuple(owned - ({child_fd} if child_fd is not None else set())):
            owned.remove(fd)
            try:
                os.close(fd)
            except OSError:
                cleanup_failed = True
        if child is not None:
            try:
                child_code, forced = _settle_child(child, child_fd)
            except Exception:
                child_code, forced = None, True
                cleanup_failed = True
        for fd in tuple(owned):
            owned.remove(fd)
            try:
                os.close(fd)
            except OSError:
                cleanup_failed = True
    uncertain = cleanup_failed or not stopped or child_code != 0 or forced or trigger in {
        "SUPERVISOR_ERROR", "GUARDIAN_EXITED", "GUARDIAN_READY_INVALID",
        "READY_IO_ERROR", "RELEASE_IO_ERROR",
    }
    _record(state_dir_fd, "supervisor-receipt.json", {
        "schema_version": 1, "kind": "GUARDIAN_SUPERVISION_RECEIPT",
        "profile_sha256": spec["profile_sha256"],
        "authority_sha256": spec["authority_sha256"],
        "state": spec["state"], "target": spec["target"], "trigger": trigger,
        "term_grace_ms": spec["term_grace_ms"],
        "ready_published": published, "release_forwarded": released,
        "target_stopped": stopped, "signals": signals,
        "guardian_returncode": child_code, "guardian_forced_stop": forced,
        "cleanup_uncertain": uncertain,
    })
    if uncertain:
        raise guardian.GuardianError("SUPERVISION_UNCERTAIN", 75)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m ddospector.lab.supervisor", allow_abbrev=False)
    for name in ("spec-fd", "target-pidfd", "control-fd", "release-fd", "ready-fd", "state-dir-fd"):
        parser.add_argument(f"--{name}", type=int, required=True)
    args = parser.parse_args(argv)
    fds = (args.spec_fd, args.target_pidfd, args.control_fd, args.release_fd,
           args.ready_fd, args.state_dir_fd)
    if min(fds) < 0:
        print("REFUSED: INVALID_FD", file=sys.stderr)
        return 78
    try:
        return run(*fds)
    except guardian.GuardianError as failure:
        print(f"REFUSED: {failure.code}", file=sys.stderr)
        return failure.exit_code
    except Exception:
        print("REFUSED: INTERNAL_ERROR", file=sys.stderr)
        return 78