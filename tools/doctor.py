"""Development environment doctor: prerequisite state only, never installation.

An absent prerequisite is reported as BLOCKED so a contributor can tell environment
absence apart from a product failure. The doctor inspects by lookup alone: it runs no
command, so a probe callback handed to it is never invoked.
"""

import argparse
import os
import shutil
from pathlib import Path

from tools import blockage

OK = "OK"
CHECKS = ("uv", "node", "npm", "container_runtime", "chromium")

HINTS = {
    "uv": "install uv (https://docs.astral.sh/uv/), then run make setup",
    "node": "install Node 22 LTS, then run npm --prefix web ci",
    "npm": "npm ships with Node; install Node 22 LTS",
    "container_runtime": "install Docker or podman and load postgres:16.6-alpine3.21",
    "chromium": "run make setup, which installs the Playwright Chromium browser",
}


def entry(name, present, detail, hint):
    status = OK if present else blockage.BLOCKED
    return {"name": name, "status": status, "detail": detail, "hint": hint}


def inspect(which=shutil.which, env=None, versions=None, home=None, probe=None):
    """Classify each prerequisite. `probe` is accepted but never called."""
    env = dict(env or os.environ)
    versions = dict(versions or {})
    user_path = env.get("PATH") or ""
    cache = Path.home() / ".cache" / "ms-playwright"
    root = Path(home) if home else Path(env.get("PLAYWRIGHT_BROWSERS_PATH") or cache)
    chromium = False
    if root.exists():
        chromium = any(p.name.startswith("chromium") and p.is_dir() for p in root.glob("*"))

    # The container runtime is looked up under the sanitized path the harness itself uses.
    runtime_name, runtime = None, None
    for name in ("docker", "podman"):
        found = which(name, path=blockage.SANITIZED_PATH)
        if found:
            runtime_name, runtime = name, found
            break

    detail = f"{runtime_name} {runtime or ''}".strip()
    return [
        entry("uv", which("uv", path=user_path), versions.get("uv", ""), HINTS["uv"]),
        entry("node", which("node", path=user_path), versions.get("node", ""), HINTS["node"]),
        entry("npm", which("npm", path=user_path), versions.get("npm", ""), HINTS["npm"]),
        entry("container_runtime", runtime, detail, HINTS["container_runtime"]),
        entry("chromium", chromium, str(root), HINTS["chromium"]),
    ]


def exit_code(results):
    """0 when every prerequisite is present, 2 when one is absent; never a product verdict."""
    return 0 if all(r["status"] == OK for r in results) else 2


def render(results):
    lines = ["DDoSpector doctor - prerequisite check; it does not install anything"]
    for result in results:
        lines.append(f"{result['status']:>7}  {result['name']:<17} {result['detail']}")
        if result["status"] != OK:
            lines.append(f"          hint: {result['hint']}")
    return "\n".join(lines)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument(
        "--s02-inputs", action="append", metavar="ABSOLUTE_DIRECTORY",
        help="Inventory named S02 review files instead of checking development tools",
    )
    args = parser.parse_args()
    if args.s02_inputs is not None:
        if len(args.s02_inputs) != 1:
            parser.error("specify exactly one S02 directory")
        from tools.s02_review_inputs import report

        raise SystemExit(report(args.s02_inputs[0]))
    found = inspect()
    print(render(found))
    raise SystemExit(exit_code(found))
