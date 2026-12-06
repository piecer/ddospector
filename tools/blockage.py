"""Prerequisite blockage classification: an absent environment is BLOCKED, not a pass.

A missing container runtime or an uncached pinned image is an environment prerequisite,
not a product defect and not a pass. The suite must report it separately so a contributor
cannot read an unavailable environment as a green run.
"""

import shutil

BLOCKED = "BLOCKED"
SANITIZED_PATH = "/usr/bin:/bin"


def docker_available(path=SANITIZED_PATH):
    return shutil.which("docker", path=path) is not None


def reason(label):
    return f"{BLOCKED}: {label} (prerequisite absent, not executed)"


def reason_of(report):
    longrepr = getattr(report, "longrepr", None)
    if isinstance(longrepr, tuple) and longrepr:
        return str(longrepr[-1])
    return str(longrepr or getattr(report, "reason", ""))


def blocked_counts(stats):
    """Count prerequisite skips separately from passes and ordinary skips.

    pytest prefixes skip reasons ("Skipped: ..."), so the BLOCKED marker is located rather
    than assumed to start the string.
    """
    counts = {}
    for report in stats.get("skipped", []):
        label = reason_of(report)
        position = label.find(BLOCKED)
        if position < 0:
            continue
        key = label[position:]
        counts[key] = counts.get(key, 0) + 1
    return counts


def summary(counts, passed):
    lines = [
        f"{passed} passed; {sum(counts.values())} BLOCKED "
        "(prerequisite absent; not counted as passed)"
    ]
    for label, count in sorted(counts.items()):
        lines.append(f"  {count} {label}")
    return "\n".join(lines)
