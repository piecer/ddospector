"""PostgreSQL round trip with a selected OFFLINE worker and server scenario."""
import json
import sys
from pathlib import Path

import pytest

from tools import s02_harness as h

pytestmark = pytest.mark.requires_docker


def test_project_store_roundtrip(owned_pg):
    owned_pg.revalidate()
    root = Path(__file__).resolve().parents[2]
    output = owned_pg.directory / "projects"
    output.mkdir()
    handoff = output / "handoff.json"
    handoff.write_text(json.dumps({"root": str(root), "output": str(output),
                                   "socket": str(owned_pg.socket),
                                   "owner": owned_pg.owner_process}))
    result = h.run_child([sys.executable, str(root / "tests/runs/trial_project_probe.py"),
                          str(handoff)], output, 90, lambda event: None)
    (output / "probe.log").write_text(result.stdout + result.stderr)
    assert not result.timed_out and result.code == 0, str(output / "probe.log")
    assert json.loads((output / "verified.json").read_bytes()) == {"revision": 2, "records": 2}
