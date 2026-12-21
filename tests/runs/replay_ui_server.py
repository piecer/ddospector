"""Private A04 child: serve the built UI and hold one real API capture before admission."""

import asyncio
import json
import os
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from phase1_probe import ROOT
from starlette.responses import FileResponse, Response


def factory():
    from offline_replay_probe import RUNS, maximum_version, remove_fixture_source
    from scenario_producer import definition, register_targets

    from aiddos.runs.lifetime import Operation
    from ddospector.api.app import create_app

    out = Path(os.environ["A04_OUTPUT"])
    order, source = out.name.rsplit("-", 1)
    assert order in {"read-first", "commit-first", "direct"} and source in {"missing", "corrupt"}
    # No supplied registry path: even the intentional loss is confined to fresh fixture data.
    state = out / "state"
    state.mkdir(mode=0o700)
    app = create_app(state_path=state / "draft.json")
    with TestClient(app, base_url="http://localhost") as client:
        saved = client.post(
            "/api/v1/scenarios",
            json={"revision": 0, "definition": definition(register_targets(client))},
        )
        assert saved.status_code == 201
        scenario = maximum_version(client, saved.json()["scenario"])
    owner = os.environ["A04_OWNER"]
    seed = {"scenario": scenario, "owner": owner, "order": order, "source": source}
    (out / "seed.json").write_text(json.dumps(seed))
    dist = ROOT / "web/dist"
    static = {"/runs": dist / "index.html", "/favicon.svg": dist / "favicon.svg"}
    static.update({
        "/assets/" + p.name: p for p in (dist / "assets").iterdir()
        if p.is_file() and p.suffix in {".css", ".js"}
    })
    assert all(p.resolve().is_relative_to(dist) and not p.is_symlink() for p in static.values())
    release = asyncio.Event()
    native_capture = Operation.capture
    original = None
    posts = 0

    async def capture(op, peer, request):
        nonlocal original
        assert original is None
        selected = await native_capture(op, peer, request)
        assert selected["scenario"] == scenario and peer.path.parent == state
        original = request
        remove_fixture_source(peer.path, source)
        (out / "captured").touch(exist_ok=False)
        if order == "read-first":
            # Wait outside any SQL transaction, without changing the API's five-second budget.
            await asyncio.wait_for(release.wait(), 4)
        return selected

    async def serve(scope, receive, send):
        nonlocal posts
        if scope["type"] == "lifespan":
            return await app(scope, receive, send)
        if scope["type"] != "http":
            return await send({"type": "websocket.close"})
        path, method = scope["path"], scope["method"]
        if method == "GET" and path in static:
            response = FileResponse(static[path], headers={"X-Replay-Owner": owner})
            return await response(scope, receive, send)
        if method == "POST" and path == RUNS and not scope["query_string"]:
            posts += 1
            if posts > 2 or dict(scope["headers"]).get(b"x-a04-owner") != owner.encode():
                (out / "unexpected-post").touch()
                return await Response(status_code=403)(scope, receive, send)
        elif method != "GET" or not path.startswith("/api/v1/"):
            return await Response(status_code=405)(scope, receive, send)

        async def observe(message):
            if message["type"] == "http.response.start":
                status = message["status"]
                if 300 <= status < 400:
                    (out / "redirect").touch()
                    raise RuntimeError("unexpected redirect")
                if path.startswith(RUNS) or path == "/api/v1/scenarios":
                    with (out / "wire.jsonl").open("a") as stream:
                        stream.write(json.dumps([method, path, status]) + "\n")
                if (
                    original
                    and path == RUNS + "/by-request/" + original["request_id"]
                    and order == "read-first"
                    and status == 404
                ):
                    release.set()
            await send(message)

        if method == "POST" and posts == 1:
            with patch.object(Operation, "capture", capture):
                return await app(scope, receive, observe)
        return await app(scope, receive, observe)

    return serve
