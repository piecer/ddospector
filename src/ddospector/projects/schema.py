"""Separate versioned trial project schema; request readiness is strictly read-only."""

import hashlib
import json
from pathlib import Path

from aiddos.api.errors import DraftError
from aiddos.evidence import schema as evidence
from aiddos.runs import schema as core
from aiddos.runs.config import driver

SQL = Path(__file__).with_name("001_projects.sql")
SHAPE = core.SHAPE.replace("aiddos_runs_v1", "ddospector_projects_v1")
EXTRA_SHAPE = evidence.EXTRA_SHAPE.replace("ddospector_evidence_v1", "ddospector_projects_v1")


def checksum():
    return hashlib.sha256(SQL.read_bytes()).hexdigest()


async def shape(execute):
    rows = await execute(SHAPE)
    extra = await execute(EXTRA_SHAPE)
    return hashlib.sha256(json.dumps([rows, extra], separators=(",", ":")).encode()).hexdigest()


async def ready(execute):
    pg = driver()
    try:
        rows = await execute(
            "SELECT singleton,version,checksum,shape FROM ddospector_projects_v1.schema_version "
            "LIMIT 2"
        )
        if (len(rows) != 1 or rows[0][:3] != (True, 1, checksum())
                or rows[0][3] != await shape(execute)):
            raise DraftError("PROJECT_NOT_READY")
        flags = await execute(
            "SELECT pg_has_role('aiddos_s02','aiddos_s02_owner','MEMBER'),"
            "has_schema_privilege('aiddos_s02','ddospector_projects_v1','CREATE')"
        )
        if flags != [(False, False)]:
            raise DraftError("PROJECT_NOT_READY")
    except (pg.errors.UndefinedTable, pg.errors.UndefinedColumn, pg.errors.InvalidSchemaName):
        raise DraftError("PROJECT_NOT_READY") from None
