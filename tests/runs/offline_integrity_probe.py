"""A15: exercise runtime privileges separately from triggers and CHECK constraints."""

import asyncio
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import psycopg
from fastapi.testclient import TestClient
from lease_recovery_probe import h, invoke, snapshot
from psycopg import sql

from aiddos.api.app import create_app
from aiddos.runs.lifetime import manager
from aiddos.runs.migrate import migrate
from tests.api.scenario_producer import definition, register_targets

RUNS = "/api/v1/offline-runs"


def _reject(db, statement, args, state, message=None):
    # The rollback guard also covers the case where a forbidden statement succeeds.
    try:
        with db.transaction(force_rollback=True):
            db.execute(statement, args)
    except psycopg.Error as error:
        assert error.sqlstate == state
        if message:
            assert error.diag.message_primary == message and error.diag.constraint_name is None
        elif state.startswith("23"):
            assert error.diag.constraint_name
        return state
    raise AssertionError("forbidden statement succeeded")


def _grants(db):
    role, create, temp, usage, ddl, public, member = db.execute(
        "SELECT current_user,has_database_privilege(current_database(),'CREATE'),"
        "has_database_privilege(current_database(),'TEMP'),"
        "has_schema_privilege('aiddos_runs_v1','USAGE'),"
        "has_schema_privilege('aiddos_runs_v1','CREATE'),"
        "has_schema_privilege('public','CREATE'),pg_has_role('aiddos_s02_owner','MEMBER')"
    ).fetchone()
    assert role == "aiddos_s02" and usage is True
    assert all(flag is False for flag in (create, temp, ddl, public, member))
    tables = db.execute(
        "SELECT tablename,tableowner FROM pg_tables WHERE schemaname='aiddos_runs_v1' "
        "ORDER BY tablename"
    ).fetchall()
    privileges = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")
    grants = {}
    for table, role in tables:
        assert role == "aiddos_s02_owner"
        grants[table] = [
            op
            for op in privileges
            if db.execute(
                "SELECT has_table_privilege(current_user,%s,%s)", ("aiddos_runs_v1." + table, op)
            ).fetchone()[0]
        ]
    return grants


def _authority(data, db, queued, done):
    before = snapshot(db)
    assert list(map(len, before)) == [2, 2, 6, 1, 1]
    grants = _grants(db)
    denials = {"create": _reject(db, "CREATE TABLE aiddos_runs_v1.forbidden(n int)", (), "42501")}
    triggers = {}
    record = "immutable offline record"
    identity = "immutable offline identity"
    owner_params = h.connection_parameters(Path(data["socket"]), user="aiddos_s02_owner")
    with psycopg.connect(**owner_params, autocommit=True) as owner:
        assert owner.execute("SELECT current_user").fetchone() == ("aiddos_s02_owner",)
        assert owner.info.backend_pid != db.info.backend_pid
        for table in ("inputs", "events", "results", "jobs"):
            rel = sql.Identifier("aiddos_runs_v1", table)
            alter = sql.SQL("ALTER TABLE {} DISABLE TRIGGER USER").format(rel)
            denials[table + "-alter"] = _reject(db, alter, (), "42501")
            truncate = sql.SQL("TRUNCATE TABLE {}").format(rel)
            denials[table + "-truncate"] = _reject(db, truncate, (), "42501")
            for op, query in (
                ("update", "UPDATE {} SET run_id=run_id WHERE run_id=%s"),
                ("delete", "DELETE FROM {} WHERE run_id=%s"),
            ):
                if table == "jobs" and op == "update":
                    continue
                label = table + "-" + op
                stmt = sql.SQL(query).format(rel)
                args = (queued if table == "jobs" else done,)
                denials[label] = _reject(db, stmt, args, "42501")
                triggers[label] = _reject(
                    owner, stmt, args, "23514", identity if table == "jobs" else record
                )

    def change(key, field, message=identity):
        # Only fixed fragments below; the selected Run ID is always a bound parameter.
        statement = sql.SQL("UPDATE aiddos_runs_v1.jobs SET {} WHERE run_id=%s").format(field)
        return _reject(db, statement, (key,), "23514", message)

    triggers["id"] = change(queued, sql.SQL("run_id=gen_random_uuid()"))
    triggers["created"] = change(queued, sql.SQL("created_at=created_at-interval '1 second'"))
    triggers["deadline"] = change(queued, sql.SQL("deadline_at=deadline_at+interval '1 second'"))
    triggers["terminal"] = change(done, sql.SQL("step=step"))
    triggers["finished"] = change(done, sql.SQL("finished_at=finished_at+interval '1 second'"))
    # A terminal row would mask a missing first-start/first-cancel guard. Create
    # a nonterminal, uncommitted control and use savepoints for the two refusals.
    with db.transaction(force_rollback=True):
        control = db.execute(
            "UPDATE aiddos_runs_v1.jobs SET state='CANCEL_REQUESTED',attempt=1,generation=1,"
            "started_at=created_at,cancel_requested_at=created_at,owner_token=%s,"
            "lease_until=created_at+interval '10 seconds' WHERE run_id=%s",
            (uuid4(), queued),
        )
        assert control.rowcount == 1
        triggers["started"] = change(queued, sql.SQL("started_at=started_at+interval '1 second'"))
        triggers["cancelled"] = change(
            queued, sql.SQL("cancel_requested_at=cancel_requested_at+interval '1 second'")
        )

    constraints = {}
    for name, field in (
        ("attempt", "attempt=4,started_at=created_at"),
        ("event_count", "event_count=17"),
        ("generation", "generation=7"),
        ("state", "state='INVALID'"),
        ("owner", "owner_token=gen_random_uuid(),lease_until=deadline_at"),
        ("step", "step=3"),
        ("failure", "failure_code='DEADLINE_EXCEEDED'"),
    ):
        constraints[name] = change(queued, sql.SQL(field), message=None)
    for name, statement, args, state in (
        (
            "duplicate",
            "INSERT INTO aiddos_runs_v1.events VALUES(%s,1,%s)",
            (queued, b"{}"),
            "23505",
        ),
        ("orphan", "INSERT INTO aiddos_runs_v1.results VALUES(%s,%s)", (uuid4(), b"{}"), "23503"),
        ("empty", "INSERT INTO aiddos_runs_v1.results VALUES(%s,%s)", (queued, b""), "23514"),
        ("reservation", "UPDATE aiddos_runs_v1.quota SET reserved_bytes=0", (), "23514"),
        ("accounting", "UPDATE aiddos_runs_v1.quota SET leased_count=2", (), "23514"),
    ):
        constraints[name] = _reject(db, statement, args, state)
    return {
        "grants": grants,
        "denials": denials,
        "triggers": triggers,
        "constraints": constraints,
        "unchanged": snapshot(db) == before,
    }


def _enqueue(client, value):
    response = client.post(RUNS, json={**value, "request_id": str(uuid4())})
    assert response.status_code == 202
    return response.json()["run"]["id"]


@contextmanager
def _lifespan(app, result, incomplete):
    primary = None
    try:
        with TestClient(app, base_url="http://localhost", follow_redirects=False) as client:
            try:
                yield client
            except Exception as failure:
                primary = failure
                raise
    except RuntimeError as error:
        # An expected incomplete drain must never hide the failed probe's frame.
        if primary is not None:
            raise primary from None
        if not incomplete or str(error) != "S02_DRAIN_INCOMPLETE" or "integrity" not in result:
            raise
        assert result["integrity"]["drain"] == manager().drain_result
        (retained,) = manager().operations
        assert retained.close_attempted and not retained.connection.closed
    else:
        assert not incomplete
    result["drain"] = manager().drain_result


def exercise(data, result):
    assert asyncio.run(migrate(data["socket"])) == "INSTALLED"
    output = Path(data["output"])
    app = create_app(state_path=output / "draft.json")
    with (
        _lifespan(app, result, data["case"].endswith("-open")) as client,
        psycopg.connect(**h.connection_parameters(Path(data["socket"])), autocommit=True) as db,
    ):
        created = client.post(
            "/api/v1/scenarios",
            json={"revision": 0, "definition": definition(register_targets(client))},
        )
        assert created.status_code == 201
        scenario = created.json()["scenario"]
        value = {
            "mode": "OFFLINE",
            "scenario_id": scenario["id"],
            "scenario_version": scenario["version"],
            "scenario_digest": scenario["digest"],
        }
        mode = data["case"].removeprefix("integrity-")
        if mode.startswith(("abort-", "commit-")):
            from offline_disposal_probe import observe

            assert client.portal is not None
            result["integrity"] = client.portal.call(observe, app, db, value, mode)
            return
        queued = _enqueue(client, value)
        if mode == "worker":
            from offline_worker_disposal_probe import supervised

            result["integrity"] = supervised(data, db, client, queued)
            return
        done = _enqueue(client, value)
        assert invoke(data, done, "selected") == 0
        assert client.get(RUNS + "/" + done).json()["run"]["state"] == "SUCCEEDED"
        assert client.get(RUNS + "/" + queued).json()["run"]["state"] == "QUEUED"
        if mode == "records":
            from offline_records_probe import records

            result["integrity"] = records(client, db)
        else:
            assert mode == "authority"
            result["integrity"] = _authority(data, db, queued, done)
