"""One disposable Postgres workspace. No LIVE or outbound actions."""
import asyncio
import json
import os
import sys
from copy import deepcopy
from pathlib import Path
from uuid import uuid4

from phase1_probe import ROOT, h, invoke, save


def main(data):
    assert data["root"] == str(ROOT) and h.identity_of(data["owner"]["pid"]) == data["owner"]
    out = Path(data["output"])
    socket = data["socket"]
    os.environ["DDOSPECTOR_RUN_DB_SOCKET"] = socket
    os.environ["DDOSPECTOR_UI_STATE_PATH"] = str(out / "draft.json")
    from fastapi.testclient import TestClient
    from scenario_producer import definition, register_targets

    from aiddos.api.app import create_app
    from aiddos.api.errors import DraftError
    from aiddos.evidence.migrate import migrate as evidence
    from aiddos.runs.migrate import migrate
    from ddospector.projects.migrate import _provision
    from ddospector.projects.migrate import migrate as install

    assert asyncio.run(migrate(socket)) == "INSTALLED"
    assert asyncio.run(evidence(socket)) == "INSTALLED"
    endpoint = "/api/v1/trial-projects"
    with TestClient(create_app(), base_url="http://localhost") as client:
        before = client.get(endpoint)
        assert before.status_code == 503, before.text
        assert before.json()["code"] == "PROJECT_NOT_READY"
        try:
            asyncio.run(install(socket))
        except DraftError as exc:
            assert exc.code == "PROJECT_NOT_READY"
        else:
            raise AssertionError("A socket alone must not authorize project installation")
        assert client.get(endpoint).json()["code"] == "PROJECT_NOT_READY"
        assert asyncio.run(_provision(socket, owned_create=lambda: h.identity_of(
            data["owner"]["pid"]) == data["owner"])) == "INSTALLED"
        assert asyncio.run(install(socket)) == "MATCHING"
        assert client.get(endpoint).json() == {"items": []}
        assert client.get("/api/v1/offline-runs").status_code == 200
        assert client.get("/api/v1/evidence").status_code == 200
        created = client.post("/api/v1/scenarios", json={
            "revision": 0, "definition": definition(register_targets(client)),
        })
        assert created.status_code == 201
        scenario = created.json()["scenario"]
        link = {k: scenario[k] for k in ("id", "version", "digest")}
        run = client.post("/api/v1/offline-runs", json={
            "request_id": str(uuid4()), "mode": "OFFLINE", "scenario_id": link["id"],
            "scenario_version": link["version"], "scenario_digest": link["digest"],
        })
        assert run.status_code == 202
        run_id = run.json()["run"]["id"]
        assert invoke(data, run_id, "worker") == 0
        run_url = "/api/v1/offline-runs/" + run_id
        original = client.get(run_url)
        assert original.json()["run"]["state"] == "SUCCEEDED"
        project = {"name": "비교 1", "selected": 0, "scenarios": [{
            "name": "시간대", "version": 1, "server": link,
            "range": {"minimum": 90, "maximum": 100}, "limits": None,
        }], "records": [{"scenario": 0, "matched": 1, "observations": None,
                         "compared_at": "2026-01-01T00:00:00.000Z",
                         "ingress": {"sha256": "a"*64, "records": 2, "comparable": 2},
                         "egress": {"sha256": "b"*64, "records": 1, "comparable": 1}}]}
        key = str(uuid4())
        url = endpoint + "/" + key

        def put(p, revision=0):
            return client.put(url, json={"project": p, "revision": revision})

        assert client.get(url).status_code == 404
        invalid = deepcopy(project)
        invalid["scenarios"][0]["server"]["digest"] = "0" * 64
        assert put(invalid).status_code == 409
        invalid = deepcopy(project)
        invalid["scenarios"][0]["range"]["minimum"] = 85
        assert put(invalid).status_code == 409
        for bad in [{"raw": "never store"}, {"matched": True}, {"matched": 2}, {"scenario": 2}]:
            invalid = deepcopy(project)
            invalid["records"][0].update(bad)
            assert put(invalid).status_code == 422
        assert client.get(endpoint).json() == {"items": []}
        created = put(project)
        assert created.status_code == 200, created.text
        assert created.json() == {"id": key, "revision": 1, "project": project}
        assert client.get(url).content == created.content
        assert put(project).content == created.content
        second = deepcopy(project)
        second["records"].append({**project["records"][0], "matched": 0})
        assert put(second).status_code == 409
        assert put(second, 1).json() == {"id": key, "revision": 2, "project": second}
        assert put(project, 2).status_code == 409
        assert put({**second, "records": second["records"][::-1]}, 2).status_code == 409
        assert client.get(url).json()["project"] == second
        assert client.get(endpoint).json()["items"] == [
            {"id": key, "name": "비교 1", "revision": 2, "records": 2, "scenarios": 1}]
        assert client.get(run_url).content == original.content
        save(out / "verified.json", {"revision": 2, "records": len(second["records"])})


if __name__ == "__main__":
    main(json.loads(Path(sys.argv[1]).read_bytes()))
