import json
import os
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from aiddos.api import store as store_module
from aiddos.api.app import create_app
from aiddos.api.errors import DraftError
from aiddos.api.store import DraftStore

TARGET = {"name": "방화벽", "address": "192.0.2.10", "kind": "DUT"}


def test_target_creation_is_durable_and_audited(client, state_path):
    response = client.post("/api/v1/targets", json=TARGET)
    assert response.status_code == 201
    target = response.json()
    assert set(target) == {"id", "name", "address", "kind", "status", "created_at"}
    assert target.items() >= TARGET.items()
    assert target["status"] == "draft"
    assert datetime.fromisoformat(target["created_at"]).tzinfo is not None
    assert state_path.is_file()
    assert state_path.stat().st_mode & 0o777 == 0o600
    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as restarted:
        data = restarted.get("/api/v1/workspace").json()
        assert data["targets"] == [target]
        assert len(data["audit"]) == 1
        event = data["audit"][0]
        assert event["action"] == "target.created"
        assert event["entity_id"] == target["id"]
        assert event["origin"] == "local_operator"
        assert data["runs"] == []
    stored = json.loads(state_path.read_text())
    assert stored["format_version"] == 2  # AI-02 explicitly advances the persisted schema.
    assert stored["ai_settings"] == {
        "revision": 0,
        "profiles": [],
        "default_profile_id": None,
        "agent_profile_id": None,
        "updated_at": None,
        "execution_enabled": False,
        "connection_status": "not_tested",
    }
    assert stored["catalog_version"] == "1.0.0"
    assert not set(stored) & {"runs", "findings", "evidence", "profiles", "capabilities"}


def test_mcp_registration_is_durable_metadata_not_a_connection(client, state_path):
    drafts = []
    for endpoint, transport in [
        ("http://127.0.0.1:9999/mcp", "streamable_http"),
        ("lab-observer", "stdio"),
    ]:
        payload = {
            "name": "Observer",
            "endpoint": endpoint,
            "transport": transport,
            "usage_instructions": "Read approved counters only; no connection in UI-01.",
        }
        response = client.post("/api/v1/mcp-servers", json=payload)
        assert response.status_code == 201
        server = response.json()
        assert server.items() >= payload.items()
        assert server["status"] == "draft"
        assert server["tools_count"] == 0
        assert set(server) == {*payload, "id", "status", "tools_count", "created_at"}
        drafts.append(server)
    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as restarted:
        data = restarted.get("/api/v1/workspace").json()
        assert data["mcp_servers"] == drafts
        assert [event["action"] for event in data["audit"]] == ["mcp_server.created"] * 2


@pytest.mark.parametrize("endpoint", [
    "HTTP://127.0.0.1:9999/mcp",
    "HTTPS://mcp.example.test/mcp",
    "HtTp://mcp.example.test/mcp",
])
def test_mcp_registration_rejects_non_lowercase_http_schemes(client, endpoint):
    response = client.post("/api/v1/mcp-servers", json={
        "name": "Observer",
        "endpoint": endpoint,
        "transport": "streamable_http",
        "usage_instructions": "Read approved counters only.",
    })
    assert response.status_code == 422


@pytest.mark.parametrize("endpoint", [
    "http://mcp.example.test/tenant/../admin/mcp",
    "http://mcp.example.test/a/./b",
    "http://mcp.example.test/%zz",
    "http://mcp.example.test/한글/😀",
    "http://MCP.example.test/mcp",
    "http://mcp.example.test:80/mcp",
    "http://mcp.example.test/a/%2e/admin",
    "http://mcp.example.test/a/%2E%2e/admin",
    "http://mcp.example.test/a/.%2e/admin",
    "http://mcp.example.test/a/%2e./admin",
])
def test_mcp_registration_rejects_transport_normalized_endpoints(client, endpoint):
    response = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": endpoint, "transport": "streamable_http",
        "usage_instructions": "Read approved counters only.",
    })
    assert response.status_code == 422


@pytest.mark.parametrize("format_version", [1, 2])
@pytest.mark.parametrize("historical,canonical", [
    ("HTTP://127.0.0.1:9999/mcp", "http://127.0.0.1:9999/mcp"),
    ("http://EXAMPLE.test:80/tenant/../admin/mcp", "http://example.test/admin/mcp"),
    (
        "http://example.test/" + "😀" * 480,
        "http://example.test/" + "%F0%9F%98%80" * 480,
    ),
])
def test_historical_mixed_case_mcp_scheme_is_read_and_persisted_canonically(
        client, state_path, format_version, historical, canonical):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer",
        "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http",
        "usage_instructions": "Read approved counters only.",
    })
    assert created.status_code == 201
    state = json.loads(state_path.read_text())
    state["mcp_servers"][0]["endpoint"] = historical
    state["format_version"] = format_version
    if format_version == 1:
        state.pop("ai_settings")
    state_path.write_text(json.dumps(state))
    retained = state_path.read_bytes()

    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as restarted:
        workspace = restarted.get("/api/v1/workspace")
        assert workspace.status_code == 200, workspace.json()
        assert workspace.json()["mcp_servers"][0]["endpoint"] == canonical
        assert state_path.read_bytes() == retained
        mutation = restarted.post("/api/v1/targets", json=TARGET)
        assert mutation.status_code == 201, mutation.json()

    persisted = json.loads(state_path.read_text())
    assert persisted["format_version"] == 2
    assert persisted["mcp_servers"][0]["endpoint"] == canonical
    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as reread:
        workspace = reread.get("/api/v1/workspace")
        assert workspace.status_code == 200, workspace.json()
        assert workspace.json()["mcp_servers"][0]["endpoint"] == canonical


def test_invalid_httpx_authority_is_bounded_for_registration_and_persisted_read(
        client, state_path):
    invalid = "http://[v1.example]/mcp"
    registration = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": invalid, "transport": "streamable_http",
        "usage_instructions": "Read approved counters only.",
    })
    assert registration.status_code == 422

    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http", "usage_instructions": "Read only.",
    })
    assert created.status_code == 201
    state = json.loads(state_path.read_text())
    state["mcp_servers"][0]["endpoint"] = invalid
    state_path.write_text(json.dumps(state))
    retained = state_path.read_bytes()
    with TestClient(
        create_app(state_path=state_path),
        base_url="http://localhost",
        raise_server_exceptions=False,
    ) as restarted:
        refused = restarted.get("/api/v1/workspace")
    assert refused.status_code == 503
    assert refused.json()["code"] == "STATE_CORRUPT"
    assert state_path.read_bytes() == retained


@pytest.mark.parametrize("bad_text", ["\x00", "\u200b", "\ud800"])
def test_historical_mcp_migration_never_admits_forbidden_source_text(
        client, state_path, bad_text):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http", "usage_instructions": "Read only.",
    })
    assert created.status_code == 201
    state = json.loads(state_path.read_text())
    state["mcp_servers"][0]["endpoint"] = "HTTP://example.test/" + bad_text
    state_path.write_text(json.dumps(state, ensure_ascii=True))
    retained = state_path.read_bytes()
    with TestClient(
        create_app(state_path=state_path),
        base_url="http://localhost",
        raise_server_exceptions=False,
    ) as restarted:
        refused = restarted.get("/api/v1/workspace")
    assert refused.status_code == 503
    assert refused.json()["code"] == "STATE_CORRUPT"
    assert state_path.read_bytes() == retained


@pytest.mark.parametrize("format_version,size", [(1, 513), (2, 6145)])
def test_oversized_persisted_endpoint_is_rejected_before_transport_parsing(
        client, state_path, monkeypatch, format_version, size):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http", "usage_instructions": "Read only.",
    })
    assert created.status_code == 201
    state = json.loads(state_path.read_text())
    state["format_version"] = format_version
    if format_version == 1:
        state.pop("ai_settings")
    state["mcp_servers"][0]["endpoint"] = "h" * size
    state_path.write_text(json.dumps(state))
    monkeypatch.setattr(
        store_module,
        "canonical_http_endpoint",
        lambda *args, **kwargs: pytest.fail("transport parser called before source limit"),
    )
    with pytest.raises(DraftError) as failure:
        DraftStore(state_path).snapshot()
    assert failure.value.code == "STATE_CORRUPT"


@pytest.mark.parametrize("historical", [
    "http://127.0.0.1:9999/mcp",
    "http://EXAMPLE.test:80/tenant/../admin/mcp",
    "http://example.test/a/%2E%2e/admin/mcp",
])
def test_historical_noncanonical_mcp_endpoint_is_readable_but_not_effect_eligible(
        client, state_path, historical):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer",
        "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http",
        "usage_instructions": "Read only.",
    }).json()
    state = json.loads(state_path.read_text())
    state["mcp_servers"][0]["endpoint"] = historical
    if historical == "http://127.0.0.1:9999/mcp":
        state["format_version"] = 1
        state.pop("ai_settings")
    state_path.write_text(json.dumps(state))
    retained = state_path.read_bytes()
    store = DraftStore(state_path)
    workspace = store.snapshot()
    assert workspace["mcp_servers"][0]["id"] == created["id"]
    with pytest.raises(DraftError, match="^MCP_DECISION_INVALID$"):
        store.effect_mcp_server(created["id"])
    assert state_path.read_bytes() == retained


def test_mcp_effect_lookup_rejects_symlink_and_nonregular_state(tmp_path):
    target = tmp_path / "target.json"
    target.write_text("{}")
    link = tmp_path / "link.json"
    link.symlink_to(target)
    with pytest.raises(DraftError, match="^STATE_UNAVAILABLE$"):
        DraftStore(link).effect_mcp_server("missing")

    fifo = tmp_path / "state.fifo"
    os.mkfifo(fifo)
    with pytest.raises(DraftError, match="^STATE_CORRUPT$"):
        DraftStore(fifo).effect_mcp_server("missing")


def test_mcp_effect_lookup_rejects_oversized_state_before_json_parse(tmp_path):
    state = tmp_path / "oversized.json"
    with state.open("wb") as stream:
        stream.truncate(store_module.MAX_STATE_BYTES + 1)
    with pytest.raises(DraftError, match="^STATE_CORRUPT$"):
        DraftStore(state).effect_mcp_server("missing")


def test_mcp_effect_lookup_uses_one_persisted_image(client, state_path, monkeypatch):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http", "usage_instructions": "Read only.",
    }).json()
    store = DraftStore(state_path)
    calls = 0
    original = store._read_payload

    def once():
        nonlocal calls
        calls += 1
        if calls > 1:
            raise AssertionError("state reopened")
        return original()

    monkeypatch.setattr(store, "_read_payload", once)
    assert store.effect_mcp_server(created["id"])["endpoint"] == created["endpoint"]
    assert calls == 1


def test_persisted_null_is_corrupt_not_an_absent_workspace(client, state_path):
    state_path.write_bytes(b"null")
    for response in (
        client.get("/api/v1/workspace"),
        client.get("/api/v1/ai-settings"),
        client.post("/api/v1/targets", json=TARGET),
    ):
        assert response.status_code == 503
        assert response.json()["code"] == "STATE_CORRUPT"
    with pytest.raises(DraftError, match="^STATE_CORRUPT$"):
        DraftStore(state_path).effect_mcp_server("missing")
    assert state_path.read_bytes() == b"null"


@pytest.mark.parametrize("bad_version", [[], {}, True, 2.0])
def test_malformed_format_version_is_state_corrupt_for_workspace_and_effect_lookup(
        client, state_path, bad_version):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http", "usage_instructions": "Read only.",
    }).json()
    state = json.loads(state_path.read_text())
    state["format_version"] = bad_version
    state_path.write_text(json.dumps(state))
    store = DraftStore(state_path)
    with pytest.raises(DraftError, match="^STATE_CORRUPT$"):
        store.snapshot()
    with pytest.raises(DraftError, match="^STATE_CORRUPT$"):
        store.effect_mcp_server(created["id"])


@pytest.mark.parametrize("mutation", [
    lambda state: state.pop("mcp_servers"),
    lambda state: state.__setitem__("mcp_servers", {}),
    lambda state: state.__setitem__("targets", {}),
])
def test_structurally_corrupt_state_precedes_mcp_not_found_or_decision_errors(
        client, state_path, mutation):
    created = client.post("/api/v1/mcp-servers", json={
        "name": "Observer", "endpoint": "http://127.0.0.1:9999/mcp",
        "transport": "streamable_http", "usage_instructions": "Read only.",
    }).json()
    state = json.loads(state_path.read_text())
    mutation(state)
    state_path.write_text(json.dumps(state))
    with pytest.raises(DraftError, match="^STATE_CORRUPT$"):
        DraftStore(state_path).effect_mcp_server(created["id"])


def test_custom_skill_is_durable_versioned_guidance_not_permission(client, state_path):
    payload = {
        "name": "사용자 지침",
        "description": "Not translated",
        "category": "analysis",
        "instructions": "Review the retained evidence.\nNever invoke tools.",
    }
    response = client.post("/api/v1/skills", json=payload)
    assert response.status_code == 201
    skill = response.json()
    assert skill["version"] == "1.1.0"
    assert skill["status"] == "draft"
    assert skill["category"] == "analysis"
    for name in ("name", "description", "instructions"):
        assert skill[name] == {"en": payload[name], "ko": payload[name]}
    assert skill["allowed_operations"] == []
    assert skill["required_capabilities"] == []
    assert skill["safety_rules"]
    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as restarted:
        data = restarted.get("/api/v1/workspace").json()
        assert data["skills"][-1] == skill
        assert len(data["skills"]) == 4
        assert data["audit"][0]["action"] == "skill.created"


def test_current_safety_rules_cannot_be_relabelled_as_legacy(client, state_path):
    payload = {
        "name": "Version-bound guidance",
        "description": "Exact version policy",
        "category": "analysis",
        "instructions": "Review only.",
    }
    response = client.post("/api/v1/skills", json=payload)
    assert response.status_code == 201
    persisted = json.loads(state_path.read_text())
    persisted["skills"][-1]["version"] = "1.0.0"
    state_path.write_text(json.dumps(persisted, ensure_ascii=False, separators=(",", ":")))
    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as restarted:
        refused = restarted.get("/api/v1/workspace")
    assert refused.status_code == 503
    assert refused.json()["code"] == "STATE_CORRUPT"


def test_campaign_creation_requires_real_target_and_profile_and_survives_restart(
    client, state_path
):
    target = client.post("/api/v1/targets", json=TARGET).json()
    payload = {
        "name": "Policy review",
        "objective": "Prepare bounded lab validation",
        "target_id": target["id"],
        "profile_id": "tcpreplay-policy",
    }
    response = client.post("/api/v1/campaigns", json=payload)
    assert response.status_code == 201
    campaign = response.json()
    assert campaign.items() >= payload.items()
    assert campaign["status"] == "draft"
    assert set(campaign) == {*payload, "id", "created_at", "status"}
    before = state_path.read_bytes()
    for field in ("target_id", "profile_id"):
        response = client.post("/api/v1/campaigns", json={**payload, field: "missing"})
        assert response.status_code == 422
        assert response.json()["code"] == "INVALID_REFERENCE"
        assert state_path.read_bytes() == before
    with TestClient(create_app(state_path=state_path), base_url="http://localhost") as restarted:
        data = restarted.get("/api/v1/workspace").json()
        assert data["campaigns"] == [campaign]
        assert data["audit"][-1]["action"] == "campaign.created"
        assert data["runs"] == []
