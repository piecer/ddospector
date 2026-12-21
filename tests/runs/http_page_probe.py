"""A13: commit through a separate HTTP API while an actual read page is open."""

import asyncio
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

from http_state_probe import connect
from lease_recovery_probe import snapshot

RUNS = "/api/v1/offline-runs"


def install(data):
    """Reader child only. Pause after the native count, before fetching the page."""
    from aiddos.runs import queries

    directory = Path(data["output"])
    native = queries.quota

    async def pause(op, *, lock=False):
        assert not lock
        counts = await native(op, lock=lock)
        arm = directory / "page-arm"
        if arm.exists():
            name = arm.read_text()
            arm.unlink()
            (row,) = await op.execute(
                "SELECT pg_backend_pid(), current_setting('transaction_isolation'), "
                "current_setting('transaction_read_only')"
            )
            (directory / f"{name}.json").write_text(json.dumps([*row, *counts]))
            (directory / f"{name}-entered").touch()
            until = time.monotonic() + 1.5  # Below the real 2 s idle transaction timeout.
            while not (directory / f"{name}-release").exists():
                assert time.monotonic() < until
                await asyncio.sleep(0.005)
        return counts

    queries.quota = pause


def _page(items, after, limit, **scope):
    stop = after + limit
    return {
        "schema_version": 1,
        **scope,
        "after": after,
        "limit": limit,
        "total": len(items),
        "items": items[after:stop],
        "next_after": stop if stop < len(items) else None,
    }


def _overlap(data, reader, name, path, expected, write):
    directory = Path(data["output"])
    with connect(data) as db, ThreadPoolExecutor(max_workers=1) as pool:
        before = snapshot(db)
        (directory / "page-arm").write_text(name)
        pending = pool.submit(reader, "GET", path, provenance="HELD_" + name)
        try:
            until = time.monotonic() + 3
            while not (directory / f"{name}-entered").exists():
                assert not pending.done() and time.monotonic() < until
                time.sleep(0.005)
            pid, isolation, mode, *counts = json.loads((directory / f"{name}.json").read_bytes())
            assert counts == list(before[4][0][1:])
            write()
            committed = snapshot(db)
            assert committed != before and not pending.done()
            # No SQL on the reader while the observer verifies the other API's COMMIT.
            assert db.execute(
                "SELECT state FROM pg_stat_activity WHERE pid=%s AND xact_start IS NOT NULL",
                (pid,),
            ).fetchone() == ("idle in transaction",)
        finally:
            (directory / f"{name}-release").touch()
        status, actual = pending.result(timeout=8)
        assert (status, actual) == (200, expected), name
        assert (isolation, mode) == ("repeatable read", "on")
        assert snapshot(db) == committed
        return committed, actual


def pages(request, value, queued, data):
    from http_producer_probe import server

    runs = [queued["run"]]
    overlaps = []

    def append():
        status, detail = request("POST", RUNS, {**value, "request_id": str(uuid4())})
        assert status == 202 and detail["run"]["ordinal"] == len(runs) + 1
        runs.append(detail["run"])

    def cancel(index):
        path = RUNS + "/" + runs[index]["id"] + "/cancel"
        status, detail = request("POST", path, {})
        assert status == 200 and detail["run"]["state"] == "CANCELLED"
        assert detail["run"]["id"] == runs[index]["id"]
        runs[index] = detail["run"]  # Do not change the earlier page's expected snapshot.

    for _ in range(4):
        append()
    with server({**data, "pause_reads": True}, "api-reader") as reader:
        observed = []
        for name, after, suffix in (("first", 0, ""), ("bounded", 2, "&through=5")):
            expected = _page(runs[:5], after, 2, through=5)
            path = RUNS + f"?after={after}&limit=2" + suffix

            def write(index=after):
                append()
                cancel(index)
                if index == 0:
                    cancel(3)  # A later page must NOT freeze this state at the first GET.

            committed, page = _overlap(data, reader, name, path, expected, write)
            assert [str(row[0]) for row in committed[0]] == [run["id"] for run in runs]
            assert {str(row[0]): row[1] for row in committed[1]} == {
                run["id"]: run["state"] for run in runs
            }
            observed.extend(page["items"])
            overlaps.append(name)
        status, last = reader("GET", RUNS + "?after=4&through=5&limit=2")
        assert (status, last) == (200, _page(runs[:5], 4, 2, through=5))
        observed.extend(last["items"])
        assert [r["id"] for r in observed] == [r["id"] for r in runs[:5]]
        assert [r["state"] for r in observed] == ["QUEUED"] * 3 + ["CANCELLED", "QUEUED"]
        for after in (0, 2, 4, 5, 128):
            assert reader("GET", RUNS + f"?after={after}&through=5&limit=2") == (
                200,
                _page(runs[:5], after, 2, through=5),
            )
        assert reader("GET", RUNS + "?through=0") == (200, _page([], 0, 20, through=0))
        assert reader("GET", RUNS + "?through=8")[0] == 422
        status, fresh = reader("GET", RUNS)
        assert (status, fresh) == (200, _page(runs, 0, 20, through=7))
        with connect(data) as db:
            assert snapshot(db) == committed

        run_id = runs[4]["id"]
        path = RUNS + "/" + run_id + "/events"

        def events(rows):
            return [json.loads(raw) for key, _, raw in rows[2] if str(key) == run_id]

        original = events(committed)
        assert [event["seq"] for event in original] == [1]
        committed, initial = _overlap(
            data, reader, "events", path, _page(original, 0, 16, run_id=run_id), lambda: cancel(4)
        )
        overlaps.append("events")
        stream = events(committed)
        assert stream[:1] == original and stream[1]["state"] == "CANCELLED"
        # Resume a previously exhausted stream, then walk it from zero by next_after.
        cursor = initial["items"][-1]["seq"]
        assert reader("GET", path + f"?after={cursor}") == (
            200,
            _page(stream, cursor, 16, run_id=run_id),
        )
        seen = []
        cursor = 0
        for after in (0, 1):
            assert cursor == after
            status, page = reader("GET", path + f"?after={cursor}&limit=1")
            assert (status, page) == (200, _page(stream, after, 1, run_id=run_id))
            seen.extend(page["items"])
            cursor = page["next_after"]
        assert cursor is None and seen == stream
        for after in (2, 16):
            assert reader("GET", path + f"?after={after}&limit=1") == (
                200,
                _page(stream, after, 1, run_id=run_id),
            )
        assert reader("GET", path) == (200, _page(stream, 0, 16, run_id=run_id))
        with connect(data) as db:
            assert snapshot(db) == committed
    return {
        "overlaps": overlaps,
        "ordinals": [r["ordinal"] for r in observed],
        "fresh": [r["ordinal"] for r in fresh["items"]],
        "events": [event["seq"] for event in seen],
    }
