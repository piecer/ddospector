"""A20 local release evidence: distinguish API shutdown from process/fixture cleanup."""

import os
import select
import socket
from copy import deepcopy
from pathlib import Path

import psycopg
import pytest
from offline_fixtures import application_probe
from release_readback import cleanup, collision, journal

from tools import s02_harness as h
from tools.normal_wire import canonical, exact_equal, parse_json_exact

pytestmark = pytest.mark.requires_docker


@pytest.mark.parametrize("case", ["release-clean", "release-mixed"])
def test_release_lifespan(tmp_path, case, record_property):
    with h.Harness(tmp_path) as owner:
        owner.bootstrap()
        output = owner.directory / ("application-" + case)
        record_property("release_directory", str(output))
        result = application_probe(owner, case)
        owner.note("application_returned", case=case, identity=result["pid"])
    cleanup(owner, journal(owner), ["setup"])
    handoff = parse_json_exact((output / "handoff.json").read_bytes())
    assert "tests/runs/phase1_probe.py" in handoff["source"]
    assert result["case"] == case and result["unowned_denied"] is True
    assert "release" in result, "missing ASGI shutdown and retained-operation witness"
    proof = result["release"]
    mixed = case == "release-mixed"
    expected = {
        "schema_version": 1, "kind": "s02_api_drain",
        "outcome": "INCOMPLETE" if mixed else "CLEAN",
        "retained_operations": 4 if mixed else 0,
        "source_pending": 1 if mixed else 0,
        "db_pending": 2 if mixed else 0,
        "disposal_unconfirmed": 1 if mixed else 0,
    }
    assert exact_equal(proof["drain"], expected)
    assert proof["lifespan"] == ("shutdown.failed" if mixed else "shutdown.complete")
    assert proof["exception"] == ("S02_DRAIN_INCOMPLETE" if mixed else None)
    assert proof["admission"] == [503] * (6 if mixed else 4)
    assert proof["unchanged"] is True
    assert proof["after_release"] == int(mixed)
    assert proof["driver_cancel_requests"] == int(mixed)
    if mixed:
        assert 900 <= proof["grace_ms"] < 1900
        assert 5000 <= proof["source_timeout_ms"] < 6000
        assert proof["driver_cancellations"] == 1
        assert proof["source_finalizers"] == [
            "history", "read", "stream_closed", "descriptor_closed", "history_returned",
        ]
    else:
        assert proof["source_timeout_ms"] is None and not proof["source_finalizers"]
        assert proof["driver_cancellations"] == 0
    assert proof["close_attempts"] == [1] * (4 if mixed else 1)
    # Compare the process diagnostic separately from the in-memory value.
    raw = (output / "diagnostic.jsonl").read_bytes()
    assert len(raw) <= 512 and raw == canonical(expected) + b"\n"
    launch = parse_json_exact((output / "launch.json").read_bytes())
    start, end = launch["observations"]
    assert start["pid"] == result["pid"]["pid"] == end["pid"]
    assert start["start_ticks"] == result["pid"]["start_ticks"] == end["start_ticks"]
    assert not launch["stdout"] and launch["actual_exit"] == end["code"] == 0
    assert not launch["timed_out"] and not end["timed_out"] and end["reaped"] is True
    assert not Path(f"/proc/{end['pid']}").exists()


def _sentinel(owner):
    metadata = owner.metadata()
    metadata["Mounts"].sort(key=lambda m: m["Destination"])
    assert metadata["Status"] == "created" and owner.attachments() == [owner.cid]
    return {"container": metadata, "volume": owner.volume_metadata()}


def test_release_collision_and_failure(tmp_path, record_property):
    record_property("release_isolation_directory", str(tmp_path))
    # No discovery or connection to a caller database. This independently
    # created sentinel never starts postgres. Its private endpoint is a tripwire.
    with h.Harness(tmp_path / "sentinel") as sentinel, socket.socket(socket.AF_UNIX) as listener:
        path = sentinel.socket / ".s.PGSQL.5432"
        listener.bind(str(path))
        listener.listen(1)
        bound = path.stat()
        before = _sentinel(sentinel)
        contender = h.Harness(tmp_path / "contender")
        contender.name = sentinel.name
        contender.labels = sentinel.labels.copy()
        with pytest.raises(h.Blocked, match="^NAME_COLLISION$"):
            contender.create()
        contender.close()
        assert contender.state == "COLLISION" and contender.cid is contender.volume is None
        assert not contender.cidfile.exists()
        collision(contender, sentinel)
        assert exact_equal(_sentinel(sentinel), before)

        # Even with the right client options, this invocation owns no connection
        # to the other fixture. Both refusals must precede a native connect.
        with pytest.raises(AssertionError, match="^RUNS_DB_REFUSED$"):
            psycopg.connect(**h.connection_parameters(sentinel.socket))
        with (
            socket.socket(socket.AF_UNIX) as client,
            pytest.raises(AssertionError, match="^RUNS_NETWORK_DNS_REFUSED$"),
        ):
            client.connect(str(path))

        subject = h.Harness(tmp_path / "subject")
        failure = h.ProbeFailure("A20_AFTER_WRITE")
        with pytest.raises(h.ProbeFailure) as caught, subject:
            subject.bootstrap()
            assert subject.volume and sentinel.volume and subject.cid != sentinel.cid
            assert subject.volume["Name"] != sentinel.volume["Name"]
            written = subject.probe("write")
            assert written["connection_cap_enforced"] is True and written["value"]
            assert subject.probe("read")["value"] == written["value"]
            subject.note("injected_failure", primary=str(failure))
            raise failure
        assert caught.value is failure and subject.state == "CLEAN"
        after = _sentinel(sentinel)
        assert exact_equal(before, after)
        assert os.path.samestat(path.stat(), bound) and not select.select([listener], [], [], 0)[0]
        path.unlink()
        sentinel.note("survived", subject=subject.cid, contender=contender.directory.name,
                      before=before, after=after, pending_connections=0)
    assert sentinel.state == "CLEAN"
    cleanup(sentinel, journal(sentinel), [])
    rows = journal(subject)
    actions = ["setup", "write", "read"]
    cleanup(subject, rows, actions)
    # Damage only copies. Commands in a journal are observations, never executed.
    truncated = [r for r in rows if r["event"] != "volume_absence_readback"]
    with pytest.raises(AssertionError, match="VOLUME_ABSENCE"):
        cleanup(subject, truncated, actions)
    changed = deepcopy(rows)
    for row in changed:
        if row["event"] == "child_started" and row["argv"][3:] == ["rm", subject.cid]:
            row["argv"][-1] = sentinel.cid
        if row["event"] == "docker_result" and row["args"] == ["rm", subject.cid]:
            row["args"][-1] = sentinel.cid
    with pytest.raises(AssertionError, match="MUTATION_TARGET"):
        cleanup(subject, changed, actions)
    changed = deepcopy(rows)
    next(r for r in changed if r["event"] == "child_reaped")["reaped"] = 1
    with pytest.raises(AssertionError, match="CHILD_CUSTODY"):
        cleanup(subject, changed, actions)
    no_checks = [r for r in rows if r["event"] != "revalidated"]
    with pytest.raises(AssertionError, match="REVALIDATION"):
        cleanup(subject, no_checks, actions)
    changed = deepcopy(rows)
    for row in changed:
        if row["event"] == "docker_result" and row["args"][0] == "ps" and (
            row["args"][4] == "volume=" + subject.volume["Name"] and row["stdout"].strip()
        ):
            row["stdout"] += sentinel.cid + "\n"
    with pytest.raises(AssertionError, match="ATTACHMENT"):
        cleanup(subject, changed, actions)
    # Coordinated edits of both command records must fail even if they agree.
    for option in ("type=bind,src=other,dst=/socket", "type=volume,src=named,dst=/data"):
        changed = deepcopy(rows)
        pending = next(r for r in changed if r["event"] == "create_pending")["args"]
        started = next(r for r in changed if r["event"] == "child_started"
                       and r["argv"][3:] == pending)["argv"]
        index = next(i for i, arg in enumerate(pending) if arg.startswith(option.split(",")[0]))
        pending[index] = started[index + 3] = option
        with pytest.raises(AssertionError, match="CREATE_MOUNTS"):
            cleanup(subject, changed, actions)
