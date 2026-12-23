"""Check the complete controlled keyboard matrix against the selected A16 capture."""

import hashlib
import json
import re
from itertools import product
from pathlib import Path

SIZES = ("1440x1000", "1024x900", "390x844", "780x380")
HISTORY = ("terminal", "cancelled", "failed", "timed-out", "requeued", "pending")
PAGED = (*HISTORY, "ack-readback", *(f"release-{i}" for i in range(13)), "retain-21")
STEPS = {
    "direct lookup closes while pending": ("queued", "direct-close"),
    "states and ordered history": (*HISTORY, "history"),
    "full page and keyboard pagination": ("page-20", "page-0"),
    "running retry and stale detail": ("running", "stale", "poll-focus", "locale-return"),
    "close before receipt clears stay": ("closed-pending", "cleared-stay"),
    "close before receipt clears move": ("closed-pending", "cleared-move"),
    "close before receipt clears select": ("closed-pending", "cleared-select"),
    "receipt and retired invoker": ("receipt", "submitted-close"),
    "maximum source and record": ("terminal", "maximum"),
}
BASE = "/api/v1/offline-runs/"


def _capture(capture, wire):
    raw = (capture / "wire.json").read_bytes()
    assert hashlib.sha256(raw).hexdigest() == wire
    wanted = {"queued", "running", *HISTORY}
    wanted.update("history" if k == "terminal" else "history-" + k for k in tuple(wanted))
    wanted.update(("missing", "unavailable", "final-list", *PAGED))
    bodies, hashes = {}, {}
    for entry in json.loads(raw):
        label = entry["label"]
        if label not in wanted:
            continue
        assert label not in hashes and re.fullmatch("[0-9]{4}", entry["file"])
        assert entry["folder"] in ("client-wire-api", "client-wire-unavailable")
        path = capture / "producer-corpus" / entry["folder"] / (entry["file"] + ".body")
        assert path.resolve(strict=True) == path
        data = path.read_bytes()
        hashes[label] = hashlib.sha256(data).hexdigest()
        assert entry["sha256"] == hashes[label]
        bodies[label] = json.loads(data)
    assert set(hashes) == wanted
    return bodies, hashes


def _responses(row, labels, bodies, hashes):
    # Some replayed Details originated as acknowledgements. The browser reads
    # only GETs here; match canonical body hashes, not original mutation methods.
    expected = []
    for label in labels:
        if label not in bodies or label == "history":
            continue
        key = BASE + bodies[label]["run"]["id"]
        timeline = "history" if label == "terminal" else "history-" + label
        expected.extend([(key, 200, hashes[label]), (key + "/events?after=0&limit=16", 200,
                                                      hashes[timeline])])
    if "direct-close" in labels:
        expected.append(expected[0])
    if "stale" in labels:
        expected.extend([(expected[0][0], 503, hashes["unavailable"]), expected[0], expected[0]])
    if "closed-pending" in labels:
        key = BASE + bodies["queued"]["run"]["id"]
        expected = [(key, 404, hashes["missing"]), (key, 200, hashes["queued"])]
        if "cleared-select" in labels:
            other = BASE + bodies["cancelled"]["run"]["id"]
            expected.extend([
                (other, 200, hashes["cancelled"]),
                (other + "/events?after=0&limit=16", 200, hashes["history-cancelled"]),
            ])
    if "receipt" in labels:
        key = BASE + bodies["queued"]["run"]["id"]
        expected = [(key, 404, hashes["missing"])] + 2 * [
            (key, 200, hashes["queued"]), (key + "/events?after=0&limit=16", 200,
                                          hashes["history-queued"]),
        ]
    calls = row["requests"]
    assert all(c["method"] == "GET" and c["body"] is None for c in calls)
    listings = [c for c in calls if c["path"] == BASE[:-1] + "?after=0&limit=20"]
    assert len(listings) == 1 and listings[0]["status"] == 200
    if "history" in labels:
        assert listings[0]["hash"] == hashes["final-list"]
    if "page-20" in labels:
        assert [c["path"] for c in calls if c["path"].startswith(BASE[:-1] + "?")] == [
            BASE[:-1] + suffix for suffix in (
                "?after=0&limit=20",
                "?after=20&limit=20&through=21",
                "?after=0&limit=20&through=21",
            )
        ]
    assert [(c["path"], c["status"], c["hash"]) for c in calls
            if c["path"].startswith(BASE)] == expected


def _views(row, labels, locale, size, bodies):
    frames = row["snapshots"]
    assert [f["label"] for f in frames] == [*labels, "end"]
    assert all(not f["violations"] and f["locale"] == locale for f in frames)
    assert frames[-1]["saved"] is None
    changes = [op["op"] for op in frames[-1]["operations"] if op["op"] != "read"]
    receipt_case = "receipt" in labels or "closed-pending" in labels
    assert changes == (["update", "remove"] if receipt_case else [])
    for frame in frames[:-1]:
        layout, label = frame["layout"], frame["label"]
        assert f"{layout['width']}x{layout['height']}" == size
        assert 0 < layout["documentWidth"] <= layout["width"]
        if label in bodies and label != "history":
            run = bodies[label]["run"]
            assert layout["id"] == run["id"] and layout["state"] == run["state"]
            assert layout["bytes"] == 8192 and run["state"] in frame["state"]
            history = "history" if label == "terminal" else "history-" + label
            assert layout["events"] == [e["type"] for e in bodies[history]["items"]]
        if label == "maximum":
            source = bodies["terminal"]["snapshot"]["scenario"]
            long = layout["long"]
            assert long["characters"] == len(source["definition"]["objective"])
            assert long["covered"] == long["fragments"] > 1
            offsets = [v["offset"] for v in long["views"]]
            assert offsets == sorted(set(offsets)) and long["keys"] == 4 * (len(offsets) - 1)
            assert {i for v in long["views"] for i in v["reached"]} == set(range(long["fragments"]))
            assert layout["bounds"]["limit"] > 0 and layout["bounds"]["overflow"] <= 1
            assert layout["focus"]["gap"] + 0.75 >= layout["focus"]["ring"] > 0
            run = bodies["terminal"]["run"]
            expected = [run["id"], run["id"], run["request_id"], run["snapshot_digest"],
                        bodies["terminal"]["result"]["digest"], source["id"], source["digest"],
                        source["target_snapshot"]["id"], source["sink_snapshot"]["id"],
                        source["definition"]["pcap_asset"]["sha256"]]
            assert [item["value"] for item in layout["literals"]] == expected
            assert all(item["fragments"] >= len(item["value"]) for item in layout["literals"])
        if label == "history" and size == "390x844":
            assert layout["limit"] > 0 and layout["positions"] == [layout["limit"], 0]
        if label.startswith("page-"):
            after = int(label[5:])
            assert layout["ids"] == [bodies[k]["run"]["id"] for k in PAGED[after:after + 20]]
        if label == "poll-focus":
            assert layout["focused"] is True and "RUNNING" in frame["state"]
        if label.startswith("cleared-"):
            targets = {
                "cleared-stay": "INPUT", "cleared-move": "SELECT", "cleared-select": "BUTTON",
            }
            assert layout["target"] == targets[label] and frame["saved"] is None
            if label == "cleared-select":
                assert "CANCELLED" in frame["state"]
            else:
                assert "state" not in frame
        if label == "closed-pending":
            assert "state" not in frame and all(op["op"] == "read" for op in frame["operations"])
            assert json.loads(frame["saved"])["checkpoint"]["run"] == bodies["queued"]["run"]
        if label == "receipt":
            run = bodies["queued"]["run"]
            assert layout["id"]["value"] == run["request_id"]
            assert layout["digest"]["value"] == run["scenario_digest"]
            assert json.loads(frame["saved"])["checkpoint"]["run"] == run


def check_layout(output: Path, capture: Path, wire: str, version: str):
    bodies, hashes = _capture(capture, wire)
    report = json.loads((output / "results.json").read_bytes())
    (suite,) = report["suites"]
    assert suite["file"] == "runs-layout.case.ts" and not report["errors"]
    stats = report["stats"]
    assert not any(stats[k] for k in ("flaky", "skipped", "unexpected"))
    required = set(product(("en", "ko"), SIZES, STEPS))
    assert stats["expected"] == len(required) == len(suite["specs"])
    assets = None
    for spec in suite["specs"]:
        (test,) = spec["tests"]
        (attempt,) = test["results"]
        assert spec["ok"] and test["status"] == "expected" and attempt["status"] == "passed"
        assert not attempt["retry"] and not attempt["errors"]
        locale, size, title = spec["title"].split(" ", 2)
        required.remove((locale, size, title))
        assert re.fullmatch("[a-f0-9-]+", spec["id"])
        row = json.loads((output / (spec["id"] + ".json")).read_bytes())
        assert row["title"] == spec["title"] and row["scope"] == "controlled-browser-not-server"
        assert row["version"] == version and row["wire"] == wire and not row["errors"]
        if assets is None:
            assets = row["assets"]
            assert "/index.html" in assets and any(k.endswith(".js") for k in assets)
        assert row["assets"] == assets
        _responses(row, STEPS[title], bodies, hashes)
        _views(row, STEPS[title], locale, size, bodies)
    assert not required
    print(f"{stats['expected']} controlled Chromium layout cases; evidence: {output}")
