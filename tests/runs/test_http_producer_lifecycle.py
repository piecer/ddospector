"""Exercise the producer's actual Popen ownership without a database or network."""

import json
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

pytestmark = pytest.mark.requires_docker


def _exercise(output, fault):
    from http_producer_probe import child, h

    data = {"output": str(output), "environment": h.child_environment(output)}
    argv = [sys.executable, "-c", "import time; time.sleep(10)"]
    native = subprocess.Popen
    processes = []

    def capture(*args, **kwargs):
        processes.append(native(*args, **kwargs))
        return processes[-1]

    def fail_identity(pid):
        raise OSError("identity unavailable")

    if fault == "receipt":
        (output / "api-started.json").mkdir()
    observer = fail_identity if fault == "identity" else h.identity_of
    try:
        with patch.object(subprocess, "Popen", capture), patch.object(h, "identity_of", observer):
            if fault == "group":
                with child(data, "api", argv) as process:
                    assert os.getpgid(process.pid) == os.getpgrp() == os.getpid()
            else:
                expected = OSError if fault == "identity" else IsADirectoryError
                with pytest.raises(expected), child(data, "api", argv):
                    pytest.fail("startup must fail before yielding the child")
        (process,) = processes
        assert process.returncode is not None, "producer left the child unreaped"
        assert not Path(f"/proc/{process.pid}").exists()
        receipt = json.loads((output / "api-exit.json").read_bytes())
        assert receipt["reaped"] and receipt["absent"] and not receipt["rescued"]
        assert receipt["stdout_closed"] and receipt["stderr_closed"]
    finally:
        # Keep a regression from leaking even the bounded test sleeper.
        for process in processes:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=2)


@pytest.mark.parametrize("fault", ["group", "identity", "receipt"])
def test_http_child_retained_by_harness_and_reaped(tmp_path, fault):
    from tools import s02_harness as h

    observations = []
    result = h.run_child(
        [sys.executable, str(Path(__file__).resolve()), str(tmp_path), fault],
        tmp_path,
        8,
        observations.append,
    )
    assert not result.timed_out and result.code == 0, result.stderr
    assert observations[-1]["reaped"]


if __name__ == "__main__":
    _exercise(Path(sys.argv[1]), sys.argv[2])
