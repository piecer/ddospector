"""Opt-in loopback workflow. Never provision, execute or evaluate on an HTTP request."""

from fastapi import APIRouter, Request

from aiddos.api import runtime
from aiddos.api.runs import disconnected
from aiddos.runs.contracts import identifier, require
from aiddos.runs.lifetime import manager
from aiddos.startup import startup_setting

from .models import parse
from .repository import perform


def project_router(scenarios, access):
    router = APIRouter(prefix="/api/v1/trial-projects")
    socket = startup_setting("RUN_DB_SOCKET")

    async def handle(request, key=None):
        origin = request.headers.get("origin")
        expected = f"{request.url.scheme}://{request.headers['host']}"
        require(access.origin is None and runtime.mode() == "OFFLINE"
                and origin in (None, expected)
                and request.headers.get("sec-fetch-site") in (None, "same-origin", "none"),
                "PROJECT_LOCAL_ONLY")
        require(not request.scope.get("query_string"))
        if key is not None:
            identifier(key)
        value = parse(await request.body()) if request.method == "PUT" else None
        require(socket, "RUN_DB_NOT_CONFIGURED")
        return await manager().perform(
            request.scope["s02_deadline"],
            lambda op: perform(op, socket, scenarios, key, value),
            lambda: disconnected(request),
        )

    @router.get("")
    async def listing(request: Request):
        return await handle(request)

    @router.get("/{project_id}")
    async def detail(request: Request, project_id: str):
        return await handle(request, project_id)

    @router.put("/{project_id}")
    async def save(request: Request, project_id: str):
        return await handle(request, project_id)

    return router
