"""Bounded synthetic rehearsal for the standalone schedule and local alert commands."""

import argparse
import hashlib
import json
import os
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCOPE = "SYNTHETIC_REGRESSION_ONLY"
CLI_TIMEOUT_MS = 10_000


class Rejected(Exception):
    """A fixed, path-free reason; never include command output."""


def require(ok, reason="INPUT"):
    if not ok:
        raise Rejected(reason)


def parse(args):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--schedule-sha256", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--rounds", type=int, required=True)
    parser.add_argument("--pause-ms", type=int, required=True)
    parser.add_argument("--max-p95-ms", type=int, required=True)
    parser.add_argument("--max-rss-mib", type=int, required=True)
    a = parser.parse_args(args)
    if not (2 <= a.rounds <= 300 and 0 <= a.pause_ms <= 1000):
        parser.error("rounds: 2..300, pause-ms: 0..1000")
    if not (1 <= a.max_p95_ms <= 10000 and 1 <= a.max_rss_mib <= 4096):
        parser.error("max-p95-ms: 1..10000, max-rss-mib: 1..4096")
    return a


def metrics(samples, max_p95_ms, max_rss_mib):
    require(samples, "NO_SAMPLES")
    times = sorted(ns for ns, _ in samples)
    p95 = times[(95 * len(times) - 1) // 100]
    peak = max(kib for _, kib in samples)
    exceeded = []
    if p95 > max_p95_ms * 1_000_000:
        exceeded.append("P95")
    if peak > max_rss_mib * 1024:
        exceeded.append("RSS")
    return {
        "rounds": len(times),
        "p95_ns": p95,
        "max_ns": times[-1],
        "peak_rss_kib": peak,
        "exceeded": exceeded,
    }


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def preflight(a):
    # The trusted fixture and its parents must be quiescent for the entire run.
    source, target = a.input, a.output
    require(source.is_absolute() and source.resolve() == source and source.is_dir())
    require(target.is_absolute() and target.resolve() == target and target.parent.is_dir())
    require(not target.exists() and not target.is_symlink() and not target.is_relative_to(source))
    file = source / "schedule.json"
    require(stat.S_ISREG(file.lstat().st_mode) and file.stat().st_size <= 8192)
    raw = file.read_bytes()
    require(sha(raw) == a.schedule_sha256)
    doc = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(doc, dict) and set(doc) == {"kind", "dataset", "jobs"})
    require(doc["kind"] == "offline_schedule_v1" and doc["dataset"] == "SYNTHETIC")
    jobs = doc["jobs"]
    require(isinstance(jobs, list) and 1 <= len(jobs) <= 16)
    for job in jobs:
        require(isinstance(job, dict) and set(job) == {"due_ms", "batch_sha256", "binding_sha256"})
        require(type(job["due_ms"]) is int and job["due_ms"] == 0)
        for key in ("batch_sha256", "binding_sha256"):
            pin = job[key]
            require(isinstance(pin, str) and len(pin) == 64 and set(pin) <= set("0123456789abcdef"))
    require(len({(j["batch_sha256"], j["binding_sha256"]) for j in jobs}) == len(jobs))
    return jobs


def expected_alerts(policy, report):
    """Independent synthetic oracle. Never promote a held observation to a trend."""
    queue, binding = report["queue"], report["binding"]
    require(
        report["kind"] == "offline_publication_v1" and report["defense_verdict"] is None, "RESULT"
    )
    for data, kind in ((queue, "offline_review_queue_v1"), (binding, "offline_binding_check_v1")):
        require(
            data["kind"] == kind
            and data["dataset"] == "SYNTHETIC"
            and data["scope"] == SCOPE
            and data["defense_verdict"] is None
            and data["incomplete"] is True
            and data["batch_sha256"] == policy["batch_sha256"],
            "BINDING",
        )
    require(
        binding["binding_sha256"] == policy["binding_sha256"]
        and binding["queue_sha256"] == sha(encode(queue) + b"\n")
        and binding["queue_status"] == queue["status"] == "INCONCLUSIVE",
        "BINDING",
    )
    count = len(queue["cases"])
    require(
        1 <= count == len(binding["cases"]) <= 16
        and sorted(queue["review_order"]) == list(range(1, count + 1)),
        "ORDER",
    )
    events = []
    for n in queue["review_order"]:
        case, record = queue["cases"][n - 1], binding["cases"][n - 1]
        require(
            case["number"] == record["number"] == n
            and case["status"] == "INCONCLUSIVE"
            and "SYNTHETIC" in case["blockers"]
            and "OBSERVATION_HELD" in record["unknown"],
            "CASE",
        )
        for category, action, reasons in (
            ("REGISTER_MISMATCH", "CHECK_REGISTERS", record["mismatches"]),
            ("EVIDENCE_GAP", "COLLECT_EVIDENCE", case["blockers"] + record["unknown"]),
        ):
            if not reasons:
                continue
            data = {
                "kind": "offline_alert_v1",
                "scope": SCOPE,
                "dataset": "SYNTHETIC",
                "category": category,
                "next_action": action,
                "metrics": [],
                "reasons": sorted(set(reasons)),
                "report_sha256": case["report_sha256"],
                "defense_verdict": None,
            }
            raw = encode(data) + b"\n"
            events.append(({"alert_id": sha(raw), "case_number": n, "category": category}, raw))
    return events


def transitions(refs, seen):
    result = []
    for ref in refs:
        key = ref["alert_id"]
        result.append({**ref, "state": "REUSED" if key in seen else "PUBLISHED"})
        seen.add(key)
    return result


def checked_file(file):
    info = file.lstat()
    require(
        stat.S_ISREG(info.st_mode)
        and stat.S_IMODE(info.st_mode) == 0o600
        and info.st_uid == os.getuid()
        and info.st_nlink == 1
        and info.st_size <= 2**21,
        "FILE",
    )
    return info, file.read_bytes()


def inventory(folder, wanted, prior=None):
    require({p.name for p in folder.iterdir()} == set(wanted), "FILE_SET")
    stamps = {}
    for name, digest in wanted.items():
        info, raw = checked_file(folder / name)
        require(sha(raw) == digest, "BYTES")
        stamps[name] = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns)
    require(prior is None or prior == stamps, "REPLACED")
    return stamps


def invoke(command, source, output):
    # Reap only our own direct Node child. getrusage(CHILDREN) would mix runs and the build.
    with tempfile.TemporaryFile(dir=output) as stream:
        start = time.monotonic_ns()
        with subprocess.Popen(
            command,
            cwd=source,
            env={"PATH": os.defpath},
            stdin=subprocess.DEVNULL,
            stdout=stream,
            stderr=subprocess.DEVNULL,
        ) as p:
            try:
                fd = os.pidfd_open(p.pid)
                try:
                    wait = select.poll()
                    wait.register(fd, select.POLLIN)
                    require(wait.poll(CLI_TIMEOUT_MS), "TIMEOUT")
                finally:
                    os.close(fd)
                _, status, usage = os.wait4(p.pid, 0)
                p.returncode = os.waitstatus_to_exitcode(status)
            finally:
                if p.returncode is None:
                    p.kill()
        elapsed = time.monotonic_ns() - start
        require(elapsed <= CLI_TIMEOUT_MS * 1_000_000 and usage.ru_maxrss > 0, "MEASUREMENT")
        require(p.returncode in (1, 3), "CLI")
        stream.seek(0)
        raw = stream.read(2**20 + 1)
        require(len(raw) <= 2**20, "SIZE")
        data = json.loads(raw, object_pairs_hook=unique)
        require(raw == encode(data) + b"\n", "SUMMARY")
        return data, p.returncode, elapsed, usage.ru_maxrss


def receipt(folder, name, data):
    raw = encode(data) + b"\n"
    with (folder / name).open("xb") as f:
        os.fchmod(f.fileno(), 0o600)
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    return sha(raw)


def verify_audit(audit, hashes, rounds):
    # Include the cold schedule at index zero, but not in the latency denominator.
    require(len(hashes) == rounds + 1, "AUDIT_COUNT")
    inventory(audit, {f"{i:03d}.json": digest for i, digest in enumerate(hashes)})
    return sha(encode(hashes))


def check_run(report, code, kind, pin, count):
    require(
        report["dataset"] == "SYNTHETIC"
        and report["scope"] == SCOPE
        and report["kind"] == kind
        and report["schedule_sha256"] == pin
        and report["defense_verdict"] is None
        and report["incomplete"] is True
        and type(report["checks"]) is int
        and report["checks"] == 1
        and type(report["started_at_ms"]) is int
        and type(report["checked_at_ms"]) is int
        and 0 <= report["started_at_ms"] == report["checked_at_ms"]
        and len(report["jobs"]) == count
        and code == (1 if any(row["exit"] == 1 for row in report["jobs"]) else 3),
        "SUMMARY",
    )


def check_manifest(slot, pin, cases):
    # A stable but truncated queue must not become the replay oracle.
    manifest = slot / "review.json"
    require(stat.S_ISDIR(slot.lstat().st_mode), "MANIFEST")
    info = manifest.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_size <= 2048, "MANIFEST")
    raw = manifest.read_bytes()
    require(sha(raw) == pin, "MANIFEST")
    expected = {
        "kind": "offline_review_batch_v1",
        "dataset": "SYNTHETIC",
        "trust_sha256": [case["trust_sha256"] for case in cases],
    }
    require(json.loads(raw.decode("utf-8"), object_pairs_hook=unique) == expected, "MANIFEST")


def baseline(jobs, cold, results, source):
    files, alerts, repeats = {}, {}, []
    for number, (policy, row) in enumerate(zip(jobs, cold["jobs"], strict=True), 1):
        key = sha(
            encode(
                [
                    "offline_publication_v1",
                    "SYNTHETIC",
                    policy["batch_sha256"],
                    policy["binding_sha256"],
                ]
            )
        )
        name = key + ".json"
        _, raw = checked_file(results / name)
        doc = json.loads(raw, object_pairs_hook=unique)
        check_manifest(source / f"slot-{number:03d}", policy["batch_sha256"], doc["queue"]["cases"])
        events = expected_alerts(policy, doc)
        mismatch = any(item["category"] == "REGISTER_MISMATCH" for item, _ in events)
        expected = {
            "number": number,
            "attempts": 1,
            "due_ms": 0,
            "result_id": key,
            "result_sha256": sha(raw),
            "queue_sha256": doc["binding"]["queue_sha256"],
            "queue_status": "INCONCLUSIVE",
            "state": "PUBLISHED",
            "binding_status": "MISMATCH" if mismatch else "UNCONFIRMED",
            "incomplete": True,
            "exit": 1 if mismatch else 3,
        }
        require(
            encode(row) == encode(expected)
            and doc["binding"]["status"] == row["binding_status"]
            and raw == encode(doc) + b"\n",
            "RESULT",
        )
        files[name] = sha(raw)
        alerts.update({ref["alert_id"] + ".json": sha(body) for ref, body in events})
        repeats.append({**expected, "state": "REUSED", "alerts": [ref for ref, _ in events]})
    return files, alerts, repeats


def check_round(report, rows, alerts, first):
    seen = set() if first else {name.removesuffix(".json") for name in alerts}
    expected = [{**row, "alerts": transitions(row["alerts"], seen)} for row in rows]
    size = len(alerts)
    counts = {
        "distinct": size,
        "published": size if first else 0,
        "reused": 0 if first else size,
        "failed": 0,
    }
    require(
        encode(report["jobs"]) == encode(expected)
        and encode(report["alert_counts"]) == encode(counts),
        "REPLAY",
    )


def rehearse(a, jobs):
    node = shutil.which("node")
    require(
        node and Path(node).is_absolute() and sys.platform == "linux" and hasattr(os, "pidfd_open"),
        "RUNTIME",
    )
    out = a.output
    out.mkdir(mode=0o700)
    results, mailbox, audit = out / "results", out / "mailbox", out / "audit"
    for folder in (results, mailbox, audit):
        folder.mkdir(mode=0o700)
    cli = out / "diagnose.mjs"
    try:
        build = subprocess.run(
            [node, "web/build-diagnosis.mjs", cli],
            cwd=ROOT,
            env={"PATH": os.defpath},
            timeout=30,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        raise Rejected("BUILD_TIMEOUT") from None
    require(build.returncode == 0, "BUILD")
    profile = {k: v for k, v in vars(a).items() if k not in ("input", "output")}
    profile.update(cli_sha256=sha(cli.read_bytes()), scope=SCOPE, defense_verdict=None)
    profile_sha = receipt(out, "profile.json", profile)
    # Establish results without any notices, then recover them in an independent invocation.
    pin = a.schedule_sha256
    cold, code, elapsed, rss = invoke(
        [node, cli, "--run-schedule-synthetic", pin, results], a.input, out
    )
    check_run(cold, code, "offline_schedule_run_v1", pin, len(jobs))
    files, alerts, rows = baseline(jobs, cold, results, a.input)
    originals = inventory(results, files)
    inventory(mailbox, {})
    hashes = [
        receipt(
            audit, "000.json", {"report": cold, "exit": code, "elapsed_ns": elapsed, "rss_kib": rss}
        )
    ]
    notices = None
    samples = []
    for n in range(1, a.rounds + 1):
        if n > 1:
            time.sleep(a.pause_ms / 1000)
        report, rc, ns, kib = invoke(
            [node, cli, "--run-alerts-synthetic", pin, results, mailbox], a.input, out
        )
        check_run(report, rc, "offline_alert_run_v1", pin, len(jobs))
        check_round(report, rows, alerts, n == 1)
        inventory(results, files, originals)
        notices = inventory(mailbox, alerts, notices)
        hashes.append(
            receipt(
                audit,
                f"{n:03d}.json",
                {"report": report, "exit": rc, "elapsed_ns": ns, "rss_kib": kib},
            )
        )
        samples.append((ns, kib))
    audit_sha = verify_audit(audit, hashes, a.rounds)
    require(sha(checked_file(out / "profile.json")[1]) == profile_sha, "PROFILE")
    require(sha(cli.read_bytes()) == profile["cli_sha256"], "BUILD_CHANGED")
    stats = metrics(samples, a.max_p95_ms, a.max_rss_mib)
    summary = {
        **profile,
        **stats,
        "kind": "offline_soak_pilot_v1",
        "audit_sha256": audit_sha,
        "profile_sha256": profile_sha,
        "results": len(files),
        "distinct_alerts": len(alerts),
        "diagnostic_exit": code,
        "status": "LIMIT_EXCEEDED" if stats["exceeded"] else "PILOT_ONLY",
    }
    receipt(out, "summary.json", summary)
    return summary


def main(args):
    a = parse(args)
    try:
        jobs = preflight(a)
        # CPython sets stdout to None when fd 1 is closed at startup.
        require(sys.stdout is not None and not sys.stdout.closed, "OUTPUT")
        report = rehearse(a, jobs)
        line = encode(report) + b"\n"
        try:
            require(os.write(sys.stdout.fileno(), line) == len(line), "OUTPUT")
        except (OSError, ValueError):
            raise Rejected("OUTPUT") from None
        return 1 if report["exceeded"] else 0
    except Rejected as error:
        reason = str(error)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, IndexError):
        reason = "INVALID_OR_IO"
    print(f"Offline rehearsal rejected: {reason}.", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
