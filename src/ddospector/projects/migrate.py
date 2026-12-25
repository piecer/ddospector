"""Explicit owner-only atomic install during fresh workspace bootstrap."""

import asyncio
import json
import os
import stat
from pathlib import Path

from aiddos.api.errors import DraftError
from aiddos.evidence import schema as evidence
from aiddos.runs import schema as core
from aiddos.runs.config import driver, parameters
from aiddos.startup import startup_setting

from . import schema


def _fresh_session(socket, fd):
    """Require the current create supervisor's inherited receipt, not a socket or flag."""
    endpoint = Path(socket)
    workspace = endpoint.parent.parent
    receipt = workspace / "workspace.json"
    info = os.fstat(fd)
    if not (fd > 2 and stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 8192
            and os.path.samestat(info, receipt.lstat()) and endpoint.resolve() == endpoint
            and endpoint == workspace / "d/s"):
        return False
    state = json.loads(os.pread(fd, info.st_size, 0))
    session = Path(state["session"])
    parent = os.getppid()
    ticks = Path(f"/proc/{parent}/stat").read_text().rsplit(")", 1)[1].split()[19]
    supervisor = {"pid": parent, "start_ticks": ticks,
                  "boot_id": Path("/proc/sys/kernel/random/boot_id").read_text().strip()}
    actual = [[s.st_dev, s.st_ino] for s in (endpoint.parent.stat(), endpoint.stat())]
    return (state["format"] == 1 and state["phase"] == "STARTING"
            and state["root"] == str(Path(__file__).resolve().parents[3])
            and state["supervisor"] == supervisor and state["socket_identity"] == actual
            and session.parent == workspace / "sessions" and session.name.startswith("create-")
            and session.is_dir() and os.getppid() == parent)


async def migrate(socket):
    receipt = os.environ.get("DDOSPECTOR_CREATE_RECEIPT_FD")
    return await _provision(socket, owned_create=lambda: receipt is not None
                            and _fresh_session(socket, int(receipt)))


async def _provision(socket, *, owned_create):
    connection = await driver().AsyncConnection.connect(**parameters(socket, owner=True),
                                                        autocommit=True)
    try:
        async def execute(sql, args=None):
            cursor = await connection.execute(sql, args)
            return await cursor.fetchall() if cursor.description else []

        await core.settings(execute, owner=True)
        await core.ready(execute)
        await evidence.ready(execute)
        async with connection.transaction():
            await execute("SELECT pg_advisory_xact_lock(19302304)")
            exists = await execute(
                "SELECT 1 FROM pg_namespace WHERE nspname='ddospector_projects_v1'"
            )
            if exists:
                await schema.ready(execute)
                return "MATCHING"
            if not owned_create():
                raise DraftError("PROJECT_NOT_READY")
            await execute("LOCK TABLE aiddos_runs_v1.jobs, ddospector_evidence_v1.bundles "
                          "IN SHARE MODE")
            if await execute("SELECT 1 FROM aiddos_runs_v1.jobs UNION ALL "
                             "SELECT 1 FROM ddospector_evidence_v1.bundles LIMIT 1"):
                raise DraftError("PROJECT_NOT_READY")
            await execute(schema.SQL.read_text())
            await execute("INSERT INTO ddospector_projects_v1.schema_version VALUES(true,1,%s,%s)",
                          (schema.checksum(), await schema.shape(execute)))
            await schema.ready(execute)
            if not owned_create():
                raise DraftError("PROJECT_NOT_READY")
        return "INSTALLED"
    finally:
        await connection.close()


def main():
    try:
        outcome = asyncio.run(migrate(startup_setting("RUN_DB_SOCKET")))
    except (DraftError, OSError, RuntimeError):
        print('{"schema_version":1,"status":"REFUSED"}')
        return 78
    except Exception:
        print('{"schema_version":1,"status":"REFUSED"}')
        return 78
    print('{"schema_version":1,"status":"' + outcome + '"}')
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
