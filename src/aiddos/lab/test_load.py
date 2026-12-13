"""Small sequential owned-target test load using the admitted baseline transport."""

import time

from aiddos.lab import baseline, session

MAX_REQUESTS = 2
RESULT_LEAF = "test-load-result.json"


class TestLoadError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _payload(value):
    return {
        key: item for key, item in value.items()
        if key not in {"kind", "schema_version", "authority_sha256", "profile_sha256"}
    }


def execute(owner: session.SessionOwner, *, requests: int, interval_ms: int) -> dict:
    if not isinstance(owner, session.SessionOwner):
        raise TestLoadError("LIVE_NOT_ADMITTED")
    if type(requests) is not int or not 1 <= requests <= MAX_REQUESTS:
        raise TestLoadError("TEST_LOAD_PLAN_INVALID")
    if type(interval_ms) is not int or not 1000 <= interval_ms <= 5000:
        raise TestLoadError("TEST_LOAD_PLAN_INVALID")
    if owner.leaf_exists(RESULT_LEAF):
        raise TestLoadError("LIVE_ALREADY_EXECUTED")

    observations = []
    terminal = None
    for ordinal in range(1, requests + 1):
        delay = interval_ms / 1000
        if delay >= owner.remaining_seconds():
            terminal = "TEST_LOAD_WINDOW_EXHAUSTED"
            break
        time.sleep(delay)

        def action(permit):
            fields = baseline._attempt(owner, permit)
            observations.append(baseline._observation(owner, permit, fields))

        try:
            owner.run_attempt(action)
        except session.SessionError as failure:
            terminal = failure.code
            break
        observation = observations[-1]
        owner.record(
            f"test-load-attempt-{ordinal}.json",
            "TEST_LOAD_ATTEMPT_MEASUREMENT",
            ordinal=ordinal,
            **_payload(observation),
        )
        if observation["outcome"] != "BASELINE_SUCCEEDED":
            terminal = "TEST_LOAD_FAILED"
            break

    successful = sum(item["outcome"] == "BASELINE_SUCCEEDED" for item in observations)
    outcome = (
        "TEST_LOAD_COMPLETED"
        if terminal is None and len(observations) == requests and successful == requests
        else terminal or "TEST_LOAD_FAILED"
    )
    result = {
        "schema_version": 2,
        "kind": "TEST_LOAD_RESULT",
        "authority_sha256": owner.authority_sha256,
        "profile_sha256": owner.profile_sha256,
        "outcome": outcome,
        "requests_planned": requests,
        "requests_executed": len(observations),
        "successful_requests": successful,
        "interval_ms": interval_ms,
        "measurement_source": (
            "ACTUAL_RESPONSE_BYTES"
            if any(item["http_status"] is not None for item in observations)
            else "NO_RESPONSE_OBSERVED"
        ),
    }
    owner.record(RESULT_LEAF, "TEST_LOAD_RESULT", **_payload(result))
    return result
