"""D3: separate LIVE and AI admission from unconditional OFFLINE rejection."""

import json
from uuid import uuid4

import pytest
from test_boundary import asgi_request

from aiddos.api import ai_probe, live_api, runs
from aiddos.api.app import create_app
from aiddos.api.encoding import strict_json
from aiddos.api.scenario_store import ScenarioStore
from aiddos.api.store import DraftStore
from tests.runs.s01_legacy import CLOSED_RESPONSES, DENIALS

INVALID = (422, "VALIDATION_ERROR", "Invalid request data.")


@pytest.mark.parametrize("live", [None, " 1", "1"])
@pytest.mark.parametrize("ai", [None, " 1", "1"])
def test_offline_authority_matrix(state_path, monkeypatch, live, ai):
    # Exercise only the in-process request boundary. No approved request is sent
    # to a legacy handler; the malformed JSON must stop at the grammar check.
    for name in ("DDOSPECTOR_LIVE_OUTBOUND", "DDOSPECTOR_AI_OUTBOUND"):
        monkeypatch.delenv(name, raising=False)
    for prefix in ("DDOSPECTOR", "AIDDOS"):
        for suffix in ("RUN_DB_SOCKET", "SCENARIO_RECOVERY_TICKET"):
            monkeypatch.delenv(f"{prefix}_{suffix}", raising=False)
    app = create_app(state_path=state_path)
    for name, flag in (("LIVE", live), ("AI", ai)):
        if flag is not None:
            monkeypatch.setenv(f"DDOSPECTOR_{name}_OUTBOUND", flag)

    def forbidden(*args, **kwargs):
        pytest.fail("refusal reached storage, Runs admission or an outbound handler")

    monkeypatch.setattr(DraftStore, "_read", forbidden)
    monkeypatch.setattr(DraftStore, "_write", forbidden)
    monkeypatch.setattr(ScenarioStore, "_read", forbidden)
    monkeypatch.setattr(runs, "manager", forbidden)
    monkeypatch.setattr(ai_probe, "handle", forbidden)
    monkeypatch.setattr(live_api, "execute", forbidden)

    def rejected(path, body, reads, expected):
        messages, received = asgi_request(app, [body], [], path=path)
        status, code, message = expected
        assert (received, messages[0]["status"]) == (reads, status), path
        assert (b"cache-control", b"no-store") in messages[0]["headers"]
        payload = b"".join(m.get("body", b"") for m in messages)
        assert strict_json(payload) == {"code": code, "message": message}, path

    def denial(code):
        status, message = CLOSED_RESPONSES[code]
        return status, code, message

    for path, code in DENIALS.items():
        admitted = (path == "/api/v1/runs" and live == "1") or (
            path.startswith("/api/v1/ai-settings/") and ai == "1"
        )
        rejected(path, b"{", int(admitted), INVALID if admitted else denial(code))

    offline = "/api/v1/offline-runs"
    value = {
        "request_id": str(uuid4()),
        "mode": "LIVE",
        "scenario_id": str(uuid4()),
        "scenario_version": 1,
        "scenario_digest": "a" * 64,
    }
    rejected(offline, b'{"mode":"LIVE"}', 1, INVALID)
    rejected(offline, json.dumps(value).encode(), 1, denial("LIVE_NOT_AVAILABLE"))
    assert not list(state_path.parent.iterdir())
