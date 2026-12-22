"""A18: supervise a selected first attempt only after independently reading the queue."""

import sys
from datetime import UTC, timedelta
from uuid import UUID

import psycopg
from lease_recovery_probe import snapshot
from manifest_cases import expected_bytes
from offline_replay_probe import RUNS
from operator_handoff_probe import history, timestamp
from phase1_probe import ROOT, h
from pipeline_observations import EVENTS, LIST, check_dispatches, read

from tests.api.scenario_producer import canonical, digest
from tools.normal_wire import exact_equal, parse_json_exact, sha
from tools.s02_web_probe import durable

SUCCESS = ["QUEUED", "CLAIMED", "SNAPSHOT_VERIFIED", "MANIFEST_COMPILED", "SUCCEEDED"]


def sql_record(rows, scenario, ordinal, state):
    """Reconstruct public bytes from five read-only tables, never from a browser response."""
    row = rows[0][ordinal - 1]
    rid, key, position, raw, commitment, captured, snapshot_digest = row
    assert position == ordinal and rid.version == key.version == 4
    request = {
        "mode": "OFFLINE", "request_id": str(key), "scenario_id": scenario["id"],
        "scenario_version": 2, "scenario_digest": scenario["digest"],
    }
    assert raw == canonical(request) and commitment == sha(raw)
    source = {
        "schema_version": 1, "task": "offline_manifest_v1", "source_revision": 2,
        "scenario": scenario,
    }
    source["digest"] = digest(source)
    assert captured == canonical(source) and snapshot_digest == source["digest"]
    (_,), (job,), events, results = history(rows, str(rid))
    success = state == "SUCCEEDED"
    cancelled = state == "CANCELLED"
    kinds = SUCCESS if success else ["QUEUED", "CANCELLED"] if cancelled else ["QUEUED"]
    assert job[1:4] == (state, int(success), 2 if success else 0)
    assert job[10:] == (len(kinds), None, None, None, 2 if success else 0)
    created, started, updated, finished, deadline, withdrawn = job[4:10]
    assert created <= updated < deadline == created + timedelta(seconds=300)
    assert finished == (updated if success or cancelled else None)
    assert withdrawn == (updated if cancelled else None)
    if success:
        assert created <= started <= updated
    else:
        assert started is None
    times = [timestamp(t.astimezone(UTC)) if t else None for t in job[4:10]]
    run = {
        **request, "id": str(rid), "ordinal": ordinal, "task": source["task"],
        "state": state, "attempt": job[2], "generation": job[3], "snapshot_digest": snapshot_digest,
        "created_at": times[0], "started_at": times[1], "updated_at": times[2],
        "finished_at": times[3], "deadline_at": times[4], "cancel_requested_at": times[5],
        "event_count": len(kinds), "failure_code": None,
    }
    items = []
    for i, (kind, (event_id, seq, body)) in enumerate(zip(kinds, events, strict=True), 1):
        assert event_id == rid and seq == i
        at = parse_json_exact(body)["at"]
        event = {
            "seq": i, "at": at, "type": kind,
            "state": kind if kind in {"QUEUED", "CANCELLED", "SUCCEEDED"} else "RUNNING",
            "attempt": int(success and i > 1),
            "reason": "BEFORE_CLAIM" if i == 2 and cancelled else None,
            "generation": 2 if kind == "SUCCEEDED" else int(success and i > 1),
        }
        assert body == canonical(event)
        items.append(event)
    assert items[0]["at"] == times[0] and items[-1]["at"] == times[2]
    assert not success or items[1]["at"] == times[1]
    result = None
    if success:
        spec = scenario["definition"]
        expected = expected_bytes(snapshot_digest, spec, ("ALLOW", "ALLOW", False),
                                  spec["evidence_requirements"], "NOT_DECLARED")
        assert results == [(rid, expected)]
        result = parse_json_exact(expected)
    else:
        assert not results
    page = {"schema_version": 1, "run_id": str(rid), "after": 0, "limit": 16,
            "total": len(items), "items": items, "next_after": None}
    return {"schema_version": 1, "run": run, "snapshot": source, "result": result}, page


def checkpoint(out, rows, states, label):
    seed = read(out / "seed.json")
    scenario = seed["scenario"]
    assert len(canonical(scenario)) == 8192 and scenario["digest"] == digest(scenario)
    assert scenario["execution_enabled"] is False and scenario["version"] == 2
    registry = out / "state/draft.json.scenarios.json"
    preserved = read(registry.with_suffix(".preserved"))
    assert preserved["revision"] == 2
    assert exact_equal(preserved["scenarios"][0]["versions"][1], scenario)
    if seed["source"] == "missing":
        assert not registry.exists()
    else:
        assert registry.read_bytes() == b"invalid registry"
    count = len(states)
    assert len(rows[0]) == len(rows[1]) == count
    assert rows[4] == [(True, count, states.count("QUEUED"), 0, count * 65536)]
    sql = out / ("sql-" + label)
    sql.mkdir(mode=0o700)
    records = []
    for i, state in enumerate(states, 1):
        detail, events = sql_record(rows, scenario, i, state)
        records.append(detail["run"])
        for name, data in (("detail", canonical(detail)), ("events", canonical(events)),
                           ("request", rows[0][i - 1][3]), ("snapshot", rows[0][i - 1][5])):
            (sql / f"{i}.{name}").write_bytes(data)
        if state == "SUCCEEDED":
            (sql / f"{i}.result").write_bytes(history(rows, detail["run"]["id"])[3][0][1])
    assert sum(r["event_count"] for r in records) == len(rows[2])
    assert len(rows[3]) == states.count("SUCCEEDED")
    listing = {"schema_version": 1, "after": 0, "limit": 20, "through": count,
               "total": count, "items": records, "next_after": None}
    (sql / "list").write_bytes(canonical(listing))
    durable(sql / "quota.json", rows[4][0])
    return records[-1]["id"]


class Pipeline:
    def __init__(self, output, owner, version, check_binding):
        self.out, self.owner, self.version = output, owner, version
        self.check_binding = check_binding
        self.order, self.source = output.name.rsplit("-", 1)
        self.held = self.order == "held"
        self.cancel = self.order == "cancel"
        self.replay = self.order in {"direct", "read-first", "commit-first"}
        self.stage = "recovered" if self.replay else "paired" if self.held else "queued"
        self.sibling = ["CANCELLED"] if self.held else []
        self.target = "CANCELLED" if self.cancel else "SUCCEEDED"
        self.worker = None
        self.before = self.after = None

    def advance(self, native, stopping):
        stage = self.stage
        marker = self.out / (stage + ".ready")
        if stage == "done" or not marker.exists():
            return
        self.owner.revalidate()
        with psycopg.connect(**h.connection_parameters(self.owner.socket), autocommit=True) as db:
            if stage == "recovered":
                self.check_binding(self.out, db, self.version, "replay.json")
                self.recovered = snapshot(db)
                self.stage = "queued"
            elif stage == "paired":
                self.paired = snapshot(db)
                checkpoint(self.out, self.paired, ["QUEUED", "QUEUED"], stage)
                self.stage = "queued"
            elif stage == "queued":
                self.before = snapshot(db)
                run_id = checkpoint(self.out, self.before, self.sibling + ["QUEUED"], stage)
                assert run_id == (self.out / "queued.id").read_text()
                if self.replay:
                    assert self.before == self.recovered
                    assert run_id == read(self.out / "verified.json")["run"]
                if self.held:
                    assert self.paired[0] == self.before[0]
                    assert history(self.paired, run_id) == history(self.before, run_id)
                self.run_id = run_id
                assert (self.out / "queued.body").read_bytes() == self.body(stage, "detail")
                assert (self.out / "queued.dom").read_bytes() == self.body(stage, "detail")
                assert read(self.out / "queued.json")["saved"] is None
                assert not stopping() and self.worker is None
                if not self.cancel:
                    self.worker = native.launch(
                        "worker",
                        [sys.executable, "-m", "ddospector.runs.worker", "--run-id", run_id],
                        {"PYTHONPATH": str(ROOT / "src"),
                         "DDOSPECTOR_RUN_DB_SOCKET": str(self.owner.socket)},
                    )
                self.stage = "terminal"
            else:
                assert self.before is not None
                if not self.cancel:
                    assert self.worker is not None and self.worker.wait(timeout=5) == 0
                self.after = snapshot(db)
                assert self.before[0] == self.after[0]
                if self.held:
                    b = str(self.before[0][0][0])
                    assert history(self.after, b) == history(self.before, b)
                states = self.sibling + [self.target]
                assert checkpoint(self.out, self.after, states, stage) == self.run_id
                assert (self.out / "terminal.id").read_text() == self.run_id
                assert (self.out / "terminal.dom").read_bytes() == self.body(stage, "detail")
                self.stage = "done"
        (self.out / (stage + ".checked")).touch(exist_ok=False)

    def body(self, stage, kind):
        ordinal = 2 if self.held else 1
        return (self.out / ("sql-" + stage) / f"{ordinal}.{kind}").read_bytes()

    def finish(self, db, report):
        assert self.stage == "done" and snapshot(db) == self.after
        suite, = report["suites"]
        spec, = suite["specs"]
        test, = spec["tests"]
        attempt, = test["results"]
        assert test["projectName"] == "chromium" and test["status"] == "expected"
        assert attempt["retry"] == 0 and attempt["status"] == "passed"
        assert spec["file"] == ("runs-replay.case.ts" if self.replay else "runs-pipeline.case.ts")
        out = self.out
        assert not (out / "unexpected-post").exists() and not (out / "redirect").exists()
        seed = read(out / "seed.json")
        assert (seed["order"], seed["source"]) == (self.order, self.source)
        browser = read(out / "browser.json")
        assert browser["version"] == self.version and not browser["errors"]
        assert (browser["order"], browser["source"]) == (self.order, self.source)
        path = RUNS + "/" + self.run_id
        terminal = self.body("terminal", "detail")
        events = self.body("terminal", "events")
        self.check_browser(path, terminal, events)
        durable(out / "chain.json", {
            "run": self.run_id, "worker": self.check_worker(), "state": self.target,
            "terminal_sha256": sha(terminal), "events_sha256": sha(events),
        })

    def check_worker(self):
        out = self.out
        if self.cancel:
            assert self.worker is None and not list(out.glob("worker.*"))
            return None
        worker = read(out / "worker.native-end.json")
        assert self.worker is not None
        assert worker["actual_exit"] == 0 and worker["pid"] == self.worker.pid
        assert worker["argv"] == [sys.executable, "-m", "ddospector.runs.worker",
                                  "--run-id", self.run_id]
        raw = (out / "worker.stdout").read_bytes()
        instance = h.closed_json(raw, 256)["worker_instance"]
        assert UUID(instance).version == 4
        assert raw == canonical({"status": "ready", "worker_instance": instance,
                                 "schema_version": 1}) + b"\n"
        assert (out / "worker.stderr").read_bytes() in (b"", h.WARNING)
        return instance

    def check_browser(self, path, terminal, events):
        out = self.out
        listing = (out / "sql-terminal/list").read_bytes()
        for label in ("reload", "cold"):
            proof = read(out / f"{label}.json")
            assert not proof["changes"] and proof["saved"] is None and not proof["negatives"]
            expected = [(LIST, listing), (path, terminal), (path + EVENTS, events)]
            assert proof["samples"] == [
                {"method": "GET", "path": url, "status": 200, "raw": data.decode()}
                for url, data in expected
            ]
            assert (out / f"{label}.body").read_bytes() == terminal
            assert (out / f"{label}.dom").read_bytes() == terminal
        check_dispatches(self, path, terminal, events)
