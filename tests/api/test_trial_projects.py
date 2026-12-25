"""Closed, bounded project routes: no database or network work on invalid inputs."""
from uuid import uuid4

import pytest

ROOT = "/api/v1/trial-projects"


def test_project_attestation_is_scoped_to_its_own_schema():
    from ddospector.projects.schema import EXTRA_SHAPE, SHAPE

    for sql in (SHAPE, EXTRA_SHAPE):
        assert "ddospector_projects_v1" in sql
        assert "ddospector_evidence_v1" not in sql


def test_project_list_rejects_cross_origin_and_outbound_mode(client, monkeypatch):
    host = {"Host": "127.0.0.1:5175"}
    other = host | {"Origin": "http://127.0.0.1:5173"}
    assert client.get(ROOT, headers=other).status_code == 403
    same = host | {"Origin": "http://127.0.0.1:5175"}
    assert client.get(ROOT, headers=same).status_code == 503
    assert client.get(ROOT, headers={"Sec-Fetch-Site": "same-site"}).status_code == 403
    assert client.request("GET", ROOT, content=b"{}").status_code == 400
    monkeypatch.setenv("DDOSPECTOR_AI_OUTBOUND", "1")
    assert client.get(ROOT).status_code == 403


def test_project_list_reports_unconfigured_workspace(client):
    reply = client.get(ROOT)
    assert reply.status_code == 503 and reply.json()["code"] == "RUN_DB_NOT_CONFIGURED"
    assert client.get(ROOT + "?other=1").status_code == 422
    assert client.get(ROOT + "/bad").status_code == 422
    assert client.get(ROOT, headers={"host": "foreign.example"}).status_code == 403


@pytest.mark.parametrize("body", [b'{"revision":0,"revision":1}', b'{"revision":0.0}',
                                  b'{"revision":true}', b'{"project":{"raw_pcap":[]}}'])
def test_reject_non_project_data_before_storage(client, body):
    reply = client.put(ROOT + "/" + str(uuid4()), content=body,
                       headers={"Content-Type": "application/json"})
    assert reply.status_code == 422 and reply.json()["code"] == "VALIDATION_ERROR"


def test_trial_storage_is_not_enabled_on_lan(monkeypatch, state_path):
    from fastapi.testclient import TestClient

    from aiddos.api.app import create_app

    monkeypatch.setenv("DDOSPECTOR_ALLOW_INSECURE_DEV", "1")
    monkeypatch.setenv("DDOSPECTOR_DEV_ORIGIN", "https://lab.example")
    with TestClient(create_app(state_path=state_path), base_url="https://lab.example") as client:
        assert client.get(ROOT).status_code == 403
        assert client.get(ROOT, headers={"Host": "localhost"}).status_code == 403
