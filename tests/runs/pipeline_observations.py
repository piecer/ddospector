"""Correlate A18 browser dispatch, response bytes, receipt mutations and server order."""

from offline_replay_probe import RUNS

from tests.api.scenario_producer import canonical
from tools.normal_wire import exact_equal, parse_json_exact, sha

LIST = RUNS + "?after=0&limit=20"
EVENTS = "/events?after=0&limit=16"


def read(path):
    return parse_json_exact(path.read_bytes())


def _observed(frame):
    assert frame["saved"] is None and not frame["violations"]
    rows = []
    for dispatch, sample in zip(frame["dispatches"], frame["samples"], strict=True):
        method, path = dispatch["method"], dispatch["path"]
        assert (method, path) == (sample["method"], sample["path"])
        assert not dispatch["aborted"]
        raw = sample["raw"].encode()
        assert canonical(parse_json_exact(raw)) == raw
        rows.append([method, path, sample["status"], sha(raw), dispatch["body"] or ""])
    return rows


def _receipt(directory, ordinal):
    raw = (directory / f"{ordinal}.request").read_bytes()
    detail = read(directory / f"{ordinal}.detail")
    initial = {"schema_version": 1, "request": parse_json_exact(raw),
               "request_digest": sha(raw), "checkpoint": None}
    pin = {"run": detail["run"], "result_digest": None, "source_revision": 2}
    empty = canonical(initial).decode()
    saved = canonical({**initial, "checkpoint": pin}).decode()
    return empty, saved, [
        {"op": "set", "before": None, "after": empty},
        {"op": "update", "before": empty, "after": saved},
        {"op": "update", "before": saved, "after": saved},
        {"op": "remove", "before": saved, "after": None},
    ]


def _native(chain, queued, final):
    out = chain.out
    initial = out / ("sql-paired" if chain.held else "sql-queued")
    changes, posts = [], []
    dispatches = queued["dispatches"]
    assert queued["dropped"] is (chain.cancel or chain.held)
    assert dispatches[0]["path"] == LIST
    for i in range(1, 3 if chain.held else 2):
        empty, saved, writes = _receipt(initial, i)
        changes.extend(writes)
        start = 2 * i - 1
        create = dispatches[start]
        reply = (initial / f"{i}.detail").read_bytes()
        selected = RUNS + "/" + parse_json_exact(reply)["run"]["id"]
        assert create["path"] == RUNS and create["saved"] == empty
        assert create["body"].encode() == (initial / f"{i}.request").read_bytes()
        ack = queued["samples"][start]
        assert ack["status"] == 202 and ack["raw"].encode() == reply
        # In held, the first A read is by direct ID before the ACK reaches
        # the application. The next GET must carry the actual checkpoint.
        receipts = [empty, saved] if i == 2 else [saved]
        for index, receipt in enumerate(receipts, start + 1):
            get = dispatches[index]
            assert get["path"] == selected and get["saved"] == receipt and get["method"] == "GET"
            confirmed = queued["samples"][index]
            assert confirmed["status"] == 200 and confirmed["raw"].encode() == reply
        posts.append(RUNS)
    assert exact_equal(queued["changes"], changes)
    assert [s["raw"].encode() for s in queued["samples"] if s["path"] == LIST][1:] == [
        (initial / "list").read_bytes()
    ]
    if chain.cancel or chain.held:
        first = read(initial / "1.detail")["run"]["id"]
        other = RUNS + "/" + first
        posts.append(other + "/cancel")
        cancel, = [s for s in final["samples"] if s["path"] == posts[-1]]
        assert cancel["raw"].encode() == (out / "sql-terminal/1.detail").read_bytes()
        assert cancel["status"] == 200
        sent, = [d for d in final["dispatches"] if d["path"] == posts[-1]]
        assert sent["body"] == "{}" and sent["method"] == "POST"
        if chain.cancel:
            assert sent["saved"] is None
            reads = [d for d in dispatches if d["path"] == other]
            assert [d["saved"] for d in reads[:2]] == [saved, saved]
            assert all(d["saved"] is None for d in reads[2:])
            assert all(d["method"] == "GET" for d in reads)
            if chain.source == "corrupt":
                assert len(reads) >= 3
        else:
            _paired(out, other, saved, changes, queued)
    return posts


def _paired(out, other, saved, changes, queued):
    held, paired, cancelled, cleared = [read(out / f"{name}.json") for name in (
        "held", "paired", "cancelled", "cleared",
    )]
    for frame in (held, paired, cancelled):
        assert frame["saved"] == saved and frame["changes"] == changes[:-2]
        assert frame["late"] == "held"
    assert cleared["changes"] == changes and cleared["saved"] is None
    assert cleared["late"] == "held" and not cleared["violations"]
    assert exact_equal(read(out / "settled.json"), {**cleared, "late": "consumed"})
    assert queued["late"] == "consumed"
    assert cleared["dispatches"] == cancelled["dispatches"]
    interval = cancelled["dispatches"][len(held["dispatches"]):]
    assert all(d["saved"] == saved for d in interval)
    target = RUNS + "/" + read(out / "sql-paired/2.detail")["run"]["id"]
    assert sum(d["path"] == target for d in held["dispatches"]) == 2
    assert interval[0]["path"] == target
    assert all(d["path"] in (other, other + EVENTS) for d in interval[1:-2])
    assert interval[-2]["path"] == other + "/cancel" and interval[-1]["path"] == other + EVENTS
    assert sum(d["path"] == other for d in interval) >= 2
    replies = [s["raw"].encode() for s in cancelled["samples"] if s["path"] == other + EVENTS]
    assert replies == [
        (out / f"sql-{stage}/1.events").read_bytes() for stage in ("paired", "queued")
    ]
    terminal = (out / "sql-queued/1.detail").read_text()
    assert cancelled["samples"][-2]["raw"] == terminal
    assert cleared["samples"] == cancelled["samples"]
    boundary = len(cleared["samples"])
    assert queued["samples"][:boundary] == cleared["samples"]
    assert queued["dispatches"][:boundary] == cleared["dispatches"]
    assert all(d["saved"] is None for d in queued["dispatches"][boundary:])
    # Three consumer negatives, each followed by a real, unaltered retry.
    assert queued["samples"][boundary:boundary + 6] == [
        {"path": other, "method": "GET", "status": 200, "raw": terminal}
    ] * 6
    assert queued["samples"][boundary + 6]["path"] == target
    assert queued["negatives"] == [
        {"label": label, "index": boundary + i * 2, "raw": raw, "path": other}
        for i, (label, raw) in enumerate((
            ("stale", (out / "sql-paired/1.detail").read_text()),
            ("foreign", (out / "sql-paired/2.detail").read_text()),
            ("invalid", "{"),
        ))
    ]


def _polls(chain, path, later, terminal, events):
    # A poll may see a committed progress prefix before the one-shot worker exits.
    # Compare it with the exact events retained at the terminal barrier.
    detail = parse_json_exact(chain.body("queued", "detail"))
    page = parse_json_exact(events)
    previous, pending = 1, False
    assert later[-1] == {"method": "GET", "path": path + EVENTS,
                         "raw": events.decode(), "status": 200}
    assert later[-2]["raw"].encode() == terminal
    if chain.cancel:
        assert later[-2]["path"] == path + "/cancel" and later[-2]["method"] == "POST"
    reads = later[:-2] if chain.cancel else later[:-1]
    assert reads and reads[-1]["path"] == path
    for sample in reads:
        assert sample["method"] == "GET" and sample["status"] == 200
        raw = sample["raw"].encode()
        if pending:
            assert sample["path"] == path + EVENTS
            total = parse_json_exact(raw)["total"]
            assert previous <= total <= page["total"]
            assert raw == canonical({**page, "total": total, "items": page["items"][:total]})
            pending = False
            continue
        assert sample["path"] == path
        if not chain.cancel and raw == terminal:
            assert sample is reads[-1]
            continue
        n = parse_json_exact(raw)["run"]["event_count"]
        assert previous <= n < page["total"]
        if n > 1:
            detail["run"].update(
                state="RUNNING", attempt=1, generation=1, event_count=n,
                started_at=page["items"][1]["at"], updated_at=page["items"][n - 1]["at"],
            )
        assert raw == canonical(detail)
        pending, previous = n > previous, n
    assert not pending


def check_dispatches(chain, path, terminal, events):
    out = chain.out
    queued, final = read(out / "queued.json"), read(out / "terminal.json")
    assert queued["changes"] == final["changes"]
    assert final["samples"][:len(queued["samples"])] == queued["samples"]
    assert final["dispatches"][:len(queued["dispatches"])] == queued["dispatches"]
    assert queued["negatives"] == final["negatives"]
    assert chain.held or not final["negatives"]
    assert [s["raw"].encode() for s in queued["samples"] if s["path"] == path + EVENTS] == [
        chain.body("queued", "events")
    ]
    for s in queued["samples"]:
        if s["path"] == path:
            assert s["method"] == "GET" and s["status"] == 200
            assert s["raw"].encode() == chain.body("queued", "detail")
    # There is no UI refresh or verifier read between these two SQL barriers.
    later = final["samples"][len(queued["samples"]):]
    _polls(chain, path, later, terminal, events)
    assert all(d["saved"] is None for d in final["dispatches"][len(queued["dispatches"]):])
    if chain.replay:
        assert not final["changes"] and not final["dropped"]
        assert (out / "original.body").read_bytes() == chain.body("queued", "detail")
        assert all(d["method"] == "GET" and d["saved"] is None for d in final["dispatches"])
        posts = []
    else:
        posts = _native(chain, queued, final)
    assert [d["path"] for d in final["dispatches"] if d["method"] == "POST"] == posts
    browser = read(out / "pipeline.json")
    assert 0 <= browser.pop("sourceAborts") <= (2 if chain.replay else 5)
    assert exact_equal(browser, {
        "posts": posts, "errors": [], "lang": "ko" if chain.source == "corrupt" else "en",
    })
    wire = [parse_json_exact(line) for line in (out / "http.jsonl").read_bytes().splitlines()]
    # Loss cases include the independently verified A04 prefix before observation.
    if chain.replay:
        before = read(out / "verified.json")
        assert wire[:before["http_count"]] == before["http"]
        wire = wire[before["http_count"]:]
    expected = _observed(final) + _observed(read(out / "reload.json"))
    expected.extend(_observed(read(out / "cold.json")))
    assert exact_equal(wire, expected), "API and browser transaction journals differ"
