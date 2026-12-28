"""Read-only, offline inventory. Never apply a patch or infer approval from file names."""

import argparse
import hashlib
import json
import os
import stat
from contextlib import contextmanager
from pathlib import PurePosixPath

# The I0 references identify the frozen postimage, not an independent decision.
POSTIMAGE = "9de2bdd662227fef9d8a6538bb7e366f19b381db21e3c81ae4225844b4fe08c2"
# Only the four explicitly named correction2 files. No guessed seed or W2 ledger name.
GROUPS = {
    "correction2-input": ("adjudication.json", "backend-report.json"),
    "correction2-evidence": ("owned.patch", "report.json"),
}
MAX_BYTES = 8 * 1024**2  # A limit for this inventory, not the historical contract.
DIRECTORY = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW


@contextmanager
def directory(root):
    # Walk from / without following aliases, including intermediate symlinks.
    path = PurePosixPath(root)
    if path.anchor != "/" or ".." in path.parts or len(path.parts) < 2:
        raise ValueError("absolute directory required")
    fd = os.open("/", DIRECTORY)
    try:
        for name in path.parts[1:]:
            parent, fd = fd, os.open(name, DIRECTORY, dir_fd=fd)
            os.close(parent)
        yield fd
    finally:
        os.close(fd)


def identity(info):
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= MAX_BYTES:
        raise ValueError("ineligible input")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def fingerprint(folder, name):
    before = os.stat(name, dir_fd=folder, follow_symlinks=False)
    expected = identity(before)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
    fd = os.open(name, flags, dir_fd=folder)
    try:
        if identity(os.fstat(fd)) != expected:
            raise ValueError("replaced input")
        with open(fd, "rb", closefd=False) as source:
            raw = source.read(before.st_size + 1)
        current = os.stat(name, dir_fd=folder, follow_symlinks=False)
        if (
            len(raw) != before.st_size
            or identity(current) != expected
            or identity(os.fstat(fd)) != expected
        ):
            raise ValueError("changed input")
    finally:
        os.close(fd)
    return {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


def problem(exc):
    return "MISSING" if isinstance(exc, FileNotFoundError) else "REFUSED"


def inventory(root_fd):
    files = {}
    for group, names in GROUPS.items():
        try:
            folder = os.open(group, DIRECTORY, dir_fd=root_fd)
        except OSError as exc:
            for name in names:
                files[f"{group}/{name}"] = {"error": problem(exc)}
            continue
        try:
            for name in names:
                key = f"{group}/{name}"
                try:
                    files[key] = fingerprint(folder, name)
                except (OSError, ValueError) as exc:
                    files[key] = {"error": problem(exc)}
        finally:
            os.close(folder)
    return files


def report(root):
    try:
        with directory(root) as fd:
            files = inventory(fd)
        status = "FOUND"
    except (OSError, ValueError) as exc:
        status, files = problem(exc), {}
    indexed = bool(files) and all("sha256" in item for item in files.values())
    result = {
        "inventory": "INDEXED_ONLY" if indexed else "BLOCKED",
        "root": status,
        "files": files,
        "expected_postimage_sha256": POSTIMAGE,
        "r01_decision": "NOT_ASSESSED",
        "w2_authority": "NOT_ASSESSED",
    }
    print(json.dumps(result, sort_keys=True))
    return 0 if indexed else 2


if __name__ == "__main__":
    # The original host may have no project environment. Use a trusted copy of this file.
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", help="absolute directory containing both correction2 folders")
    raise SystemExit(report(parser.parse_args().directory))
