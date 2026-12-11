"""Explicit single-Run inspection and compare-and-set recovery CLI."""

import argparse
import asyncio
import fcntl
import os

from aiddos.api.errors import DraftError
from aiddos.api.scenarios import canonical
from aiddos.startup import startup_setting

from . import schema, transitions
from .config import driver, parameters
from .contracts import identifier
from .worker_connection import ConnectionOwner


class Busy(Exception):
    """A worker or another operator currently owns the run repository."""


def selected_id(value):
    try:
        return identifier(value)
    except DraftError:
        raise argparse.ArgumentTypeError("expected an unchanged lowercase UUIDv4 Run ID") from None


def generation(value):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError("expected a non-negative generation") from None
    if str(parsed) != value or parsed < 0:
        raise argparse.ArgumentTypeError("expected a non-negative generation")
    return parsed


async def run(command, *, run_id, expected_state=None, expected_generation=None):
    owner = ConnectionOwner()
    lock_fd = None
    closed = True
    try:
        kwargs = parameters(startup_setting("RUN_DB_SOCKET"))
        lock_fd = os.open(kwargs["host"], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy() from None
        await owner.acquire(driver(), kwargs)
        await schema.settings(owner.execute)
        await schema.ready(owner.execute)
        owner.phase = "INSPECT" if command == "inspect" else "RECONCILE"
        if command == "inspect":
            return await transitions.inspect_recovery(owner, run_id)
        return await transitions.reconcile(
            owner,
            run_id,
            expected_state=expected_state,
            expected_generation=expected_generation,
        )
    finally:
        closed = await owner.dispose()
        if lock_fd is not None:
            os.close(lock_fd)
        if not closed:
            raise RuntimeError("RUN_REPOSITORY_CLOSE_UNCONFIRMED")


def parser():
    value = argparse.ArgumentParser(
        prog="python -m ddospector.runs.reconcile",
        description="Inspect or reconcile exactly one expired OFFLINE Run",
        allow_abbrev=False,
    )
    commands = value.add_subparsers(dest="command", required=True)
    inspect = commands.add_parser("inspect", allow_abbrev=False)
    inspect.add_argument("--run-id", type=selected_id, required=True)
    reconcile = commands.add_parser("reconcile", allow_abbrev=False)
    reconcile.add_argument("--run-id", type=selected_id, required=True)
    reconcile.add_argument(
        "--expected-state",
        choices=("QUEUED", "RUNNING", "CANCEL_REQUESTED"),
        required=True,
    )
    reconcile.add_argument("--expected-generation", type=generation, required=True)
    return value


def _quiet_run(args):
    saved_stderr = os.dup(2)
    quiet = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(quiet, 2)
        return asyncio.run(
            run(
                args.command,
                run_id=args.run_id,
                expected_state=getattr(args, "expected_state", None),
                expected_generation=getattr(args, "expected_generation", None),
            )
        )
    finally:
        os.dup2(saved_stderr, 2)
        os.close(quiet)
        os.close(saved_stderr)


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        result = _quiet_run(args)
    except Busy:
        result = {"schema_version": 1, "status": "BUSY"}
        code = 75
    except (DraftError, OSError, RuntimeError):
        result = {"schema_version": 1, "status": "REFUSED"}
        code = 78
    except Exception:
        result = {"schema_version": 1, "status": "FAILED"}
        code = 75
    else:
        result = {"schema_version": 1, **result}
        code = 0 if result["status"] in {"INSPECTED", "RECONCILED"} else 69
    print(canonical(result).decode(), flush=True)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
