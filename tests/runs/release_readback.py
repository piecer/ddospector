"""A20 evidence checks. Read journals as data, never as cleanup authority."""

import sys
from pathlib import Path

from tools import s02_harness as h
from tools.normal_wire import exact_equal, parse_json_exact


def journal(owner):
    return [parse_json_exact(line) for line in owner.journal.read_bytes().splitlines()]


def _children(rows):
    # An I0 borrower may be live while its owner runs Docker revalidation.
    active, seen = {}, set()
    for i, row in enumerate(rows):
        if row["event"] not in {"child_started", "child_reaped"}:
            continue
        key = row["pid"], row["start_ticks"]
        assert type(key[0]) is int and key[0] > 0 and key[1].isdigit()
        if row["event"] == "child_started":
            assert key not in seen
            active[key] = row
            seen.add(key)
            continue
        assert key in active and row["reaped"] is True, "CHILD_CUSTODY"
        assert row["timed_out"] is False
        start = active.pop(key)
        assert start.get("boot_id") == row.get("boot_id")
        outcome = rows[i + 1]
        assert outcome["event"] in {
            "docker_result", "create_result", "volume_absence_readback", "pg_child_exit",
        }
        assert type(row["code"]) is int and exact_equal(outcome["code"], row["code"])
        assert outcome["timed_out"] is False
        assert row["code"] == (1 if outcome["event"] == "volume_absence_readback" else 0)
        if outcome["event"] == "docker_result":
            assert start["argv"][3:] == outcome["args"], "COMMAND_BINDING"
        elif outcome["event"] == "create_result":
            assert start["argv"][3:] == _one(rows, "create_pending")["args"]
        elif outcome["event"] == "volume_absence_readback":
            assert start["argv"][3:] == [
                "volume", "inspect", outcome["volume"]["Name"], "--format", h.VOLUME_FORMAT,
            ]
        else:
            assert start["argv"][4:6] == ["--action", outcome["action"]]
    assert seen and not active, "CHILD_CUSTODY"
    for i, row in enumerate(rows):
        if row["event"] in {
            "docker_result", "create_result", "volume_absence_readback", "pg_child_exit",
        }:
            assert rows[i - 1]["event"] == "child_reaped", "CHILD_CUSTODY"


def _commands(owner, rows, actions):
    docker = [owner.backend.executable, "--host", "unix:///var/run/docker.sock"]
    registered = removed = False
    issued, pg = [], []
    for row in rows:
        event = row["event"]
        if event == "registered":
            registered = True
        if event == "container_absent":
            removed = True
        if event != "child_started":
            continue
        argv = row["argv"]
        if argv[0] == sys.executable:
            assert registered and not removed and len(argv) == 10
            assert argv[1:5] == [str(Path(h.__file__).resolve()), "--pg-child",
                                str(owner.directory), "--action"]
            assert argv[6:9] == ["--i0-attempt", str(len(pg) + 1), "--i0-deadline-ns"]
            assert argv[9].isdigit()
            pg.append(argv[5])
            continue
        assert argv[:3] == docker
        args = argv[3:]
        if args[0] in {"start", "stop", "exec", "rm"}:
            assert registered and not removed, "COMMAND_ORDER"
            if args[0] == "exec":
                assert args == ["exec", owner.cid, "/bin/cat", "/proc/1/comm"]
            else:
                issued.append(args)
        elif args[:2] == ["volume", "rm"]:
            assert removed, "COMMAND_ORDER"
            issued.append(args)
        elif args[0] == "create":
            assert not registered and args == _one(rows, "create_pending")["args"]
            # Check the complete argv independently of both journal entries.
            # In particular there must be no named volume or additional bind.
            expected = ["create", "--pull=never", "--name", owner.name,
                        "--cidfile", str(owner.cidfile)]
            for key, value in owner.labels.items():
                expected.extend(["--label", f"{key}={value}"])
            assert args == [
                *expected, "--network", "none", "--memory", "512m", "--pids-limit", "128",
                "--cpus", "2", "--log-driver", "json-file", "--log-opt", "max-size=10m",
                "--log-opt", "max-file=2",
                "--mount", f"type=bind,src={owner.socket},dst=/socket",
                "--mount", "type=volume,dst=/var/lib/postgresql/data",
                "--env", "POSTGRES_HOST_AUTH_METHOD=trust", "--entrypoint", "/bin/bash",
                h.IMAGE, *h.CONTAINER_COMMAND,
            ], "CREATE_MOUNTS"
            issued.append(args[:2])
        elif args[:2] == ["container", "inspect"]:
            assert args == ["container", "inspect", owner.cid, "--format", h.CONTAINER_FORMAT]
        elif args[:2] == ["volume", "inspect"]:
            assert args == ["volume", "inspect", owner.volume["Name"], "--format", h.VOLUME_FORMAT]
        elif args[0] == "ps":
            assert args[:4] == ["ps", "-a", "--no-trunc", "--filter"]
            assert args[4] in {"name=^/" + owner.name + "$", "id=" + owner.cid,
                               "volume=" + owner.volume["Name"]}
            assert args[5:] == ["--format", "{{.ID}}"]
        else:
            assert args in _preflight(owner.name)[:3]
    assert pg == actions
    expected = [["create", "--pull=never"]]
    if actions:
        expected.append(["start", owner.cid])
    expected.extend([["stop", "--timeout", "2", owner.cid], ["rm", owner.cid],
                     ["volume", "rm", owner.volume["Name"]]])
    assert issued == expected, "MUTATION_TARGET"


def _preflight(name):
    return [
        ["version", "--format", "{{json .Server.Version}}"],
        ["image", "inspect", h.IMAGE, "--format", "{{json .Id}}"],
        ["info", "--format", "{{json .DockerRootDir}}"],
        ["ps", "-a", "--no-trunc", "--filter", "name=^/" + name + "$", "--format", "{{.ID}}"],
    ]


def _one(rows, name):
    matches = [r for r in rows if r["event"] == name]
    assert len(matches) == 1, name.upper()
    return matches[0]


def collision(contender, sentinel):
    rows = journal(contender)
    _children(rows)
    assert rows[-1]["event"] == "blocked" and rows[-1]["state"] == "COLLISION"
    assert {r["event"] for r in rows} == {
        "initialized", "preflight", "child_started", "child_reaped", "docker_result", "blocked",
    }
    prefix = [contender.backend.executable, "--host", "unix:///var/run/docker.sock"]
    assert [r["argv"] for r in rows if r["event"] == "child_started"] == [
        prefix + cmd for cmd in _preflight(sentinel.name)
    ]
    assert rows[-2]["stdout"].split() == [sentinel.cid]


def _revalidation(owner, rows):
    # A revalidation must contain fresh metadata and exactly one attachment.
    history = [r for r in rows if r["event"] not in {"child_started", "child_reaped"}]
    detached = False
    for index, row in enumerate(history):
        if row["event"] == "container_absent":
            detached = True
        if row["event"] == "revalidated":
            checks = history[index - 3:index]
            assert all(item["event"] == "docker_result" for item in checks)
            assert [item["args"][0] for item in checks] == ["container", "volume", "ps"]
            assert checks[2]["args"][4] == "volume=" + owner.volume["Name"]
        if row["event"] != "docker_result":
            continue
        args = row["args"]
        if args[0] in {"stop", "rm", "start"}:
            assert history[index - 1]["event"] == "revalidated", "REVALIDATION"
        if args[:2] == ["container", "inspect"]:
            owner.validate(parse_json_exact(row["stdout"]))
        if args[:2] == ["volume", "inspect"]:
            assert exact_equal(parse_json_exact(row["stdout"]), owner.volume)
        if args[0] == "ps" and args[4].startswith("volume="):
            assert row["stdout"].split() == ([] if detached else [owner.cid]), "ATTACHMENT"


def cleanup(owner, rows, actions):
    assert owner.state == "CLEAN" and rows[-1]["event"] == "clean"
    missing = _one(rows, "volume_absence_readback")
    assert rows[-2] is missing and exact_equal(missing["volume"], owner.volume)
    name = owner.volume["Name"]
    assert not missing["stdout"].strip() and missing["stderr"].strip() == (
        f"Error response from daemon: get {name}: no such volume"
    ), "VOLUME_ABSENCE"
    _children(rows)
    _commands(owner, rows, actions)
    _revalidation(owner, rows)
    assert rows[0]["event"] == "initialized" and rows[0]["backend_kind"] == "docker"
    assert rows[0]["socket"] == str(owner.socket) and rows[0]["labels"] == owner.labels
    assert _one(rows, "preflight")["image_id"] == h.IMAGE_ID
    assert owner.cidfile.read_text().strip() == owner.cid
    receipt = _one(rows, "create_result")
    assert exact_equal({k: receipt[k] for k in owner.receipt}, owner.receipt)
    assert receipt["stdout"].strip() == owner.cid
    events = [r["event"] for r in rows]
    assert not {"blocked", "cleanup_secondary"}.intersection(events)
    registered = _one(rows, "registered")
    owner.validate(registered["metadata"])
    observed = _one(rows, "volume_observed")
    assert exact_equal(observed["volume"], owner.volume)
    assert exact_equal(observed["mounts"], registered["metadata"]["Mounts"])
    for row in rows:
        if row["event"] in {"registered", "ready", "revalidated", "clean"}:
            assert row["cid"] == owner.cid and exact_equal(row["volume"], owner.volume)
    assert events.index("create_result") < events.index("volume_observed") < events.index(
        "registered"
    ) < events.index("container_absent")
    absent = _one(rows, "container_absent")
    lookup = rows[events.index("container_absent") - 1]
    assert absent["cid"] == owner.cid and lookup["event"] == "docker_result"
    assert lookup["args"][4] == "id=" + owner.cid and not lookup["stdout"].strip()
    results = [r for r in rows if r["event"] == "docker_result"]
    assert results[-1]["args"] == ["volume", "rm", name]
    assert results[-2]["args"][4] == "volume=" + name and not results[-2]["stdout"].strip()
    assert parse_json_exact(results[-3]["stdout"]) == owner.volume
    assert [r["action"] for r in rows if r["event"] == "pg_proof"] == actions
    assert [r["action"] for r in rows if r["event"] == "pg_child_exit"] == actions
    assert events.count("ready") == int(bool(actions))
    for row in rows:
        if row["event"] == "pg_proof":
            proof = row["proof"]
            assert proof["af_unix"] is True and proof["server_major"] == 16
            assert proof["durability"] == ["on"] * 3
            assert proof["socket_settings"] == ["", "/socket", "0777"]
            assert proof["identity"] == ["aiddos_s02", "aiddos_s02", None]
