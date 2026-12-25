"""FastAPI application wiring."""

from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from threading import BoundedSemaphore

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException

from aiddos.runs.lifetime import lifespan
from aiddos.startup import startup_setting
from ddospector.projects.api import project_router

from . import ai_inference, ai_probe, live_api, mcp_broker, runtime
from .boundary import LOCAL_ACCESS, DevelopmentBoundary
from .chat import chat_router
from .chat_runtime import ChatRuntime
from .chat_tool_routes import tool_router
from .construction import serialized
from .dev_access import development_access
from .encoding import strict_json
from .errors import DraftError, error_response
from .evidence import evidence_router
from .models import (
    AgentProfile,
    AgentProfileInput,
    AISettingsInput,
    AISettingsSnapshot,
    Campaign,
    CampaignInput,
    ContextPreview,
    McpServer,
    McpServerInput,
    PreviewInput,
    Skill,
    SkillInput,
    Target,
    TargetInput,
)
from .operator_confirmation import ConfirmationRegistry
from .preview import preview_context
from .runs import runs_router
from .scenario_store import ScenarioStore
from .scenarios import scenario_router
from .store import DraftStore

AI_OUTBOUND = BoundedSemaphore(1)
MCP_OUTBOUND = BoundedSemaphore(1)
LIVE_OUTBOUND = BoundedSemaphore(1)


async def _bounded(semaphore: BoundedSemaphore, code: str, function, *args):
    if not semaphore.acquire(blocking=False):
        raise DraftError(code)
    try:
        return await run_in_threadpool(function, *args)
    finally:
        semaphore.release()


def create_app(*, state_path: str | Path | None = None) -> FastAPI:
    access = development_access()
    store = DraftStore(
        Path(
            state_path or startup_setting("UI_STATE_PATH", ".local/ui-drafts.json")
        )
    )

    scenarios = ScenarioStore(store, ticket=startup_setting("SCENARIO_RECOVERY_TICKET"))
    runs = runs_router(store, scenarios=scenarios)
    return _compose_app(store, scenarios, runs, access=access)


@serialized
def _compose_app(store, scenarios, runs, *, access=LOCAL_ACCESS) -> FastAPI:
    chat = ChatRuntime(store, scenarios)
    confirmations = ConfirmationRegistry()

    @asynccontextmanager
    async def combined_lifespan(app):
        async with lifespan(app):
            try:
                yield
            finally:
                await chat.close()

    application = FastAPI(
        docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False,
        lifespan=combined_lifespan
    )
    application.state.chat = chat
    application.add_middleware(DevelopmentBoundary, access=access)

    @application.exception_handler(Exception)
    async def unexpected_error(request, exc):
        return error_response("INTERNAL_ERROR")

    @application.exception_handler(HTTPException)
    async def http_error(request, exc):
        codes = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED"}
        return error_response(codes.get(exc.status_code, "VALIDATION_ERROR"))

    @application.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        return error_response("VALIDATION_ERROR")

    @application.exception_handler(DraftError)
    async def domain_error(request, exc):
        return error_response(exc.code)

    @application.get("/api/v1/health")
    def health():
        return {"status": "ok", "version": "0.1.0-ui", "mode": runtime.mode()}

    @application.get("/api/v1/ai-settings", response_model=AISettingsSnapshot)
    def ai_settings():
        return store.ai_snapshot()

    @application.put("/api/v1/ai-settings", response_model=AISettingsSnapshot)
    def save_ai_settings(value: AISettingsInput):
        return store.save_ai_settings(value)

    @application.get("/api/v1/workspace")
    def workspace():
        snapshot = store.snapshot()
        snapshot["capabilities"] = runtime.capabilities()
        snapshot["meta"]["mode"] = runtime.mode()
        snapshot["meta"]["live_enabled"] = snapshot["capabilities"]["live_execution"]
        return snapshot

    @application.post("/api/v1/targets", status_code=201, response_model=Target)
    def create_target(value: TargetInput):
        return store.create_target(value)

    @application.post("/api/v1/mcp-servers", status_code=201, response_model=McpServer)
    def create_mcp_server(value: McpServerInput):
        return store.create_mcp_server(value)

    @application.post("/api/v1/skills", status_code=201, response_model=Skill)
    def create_skill(value: SkillInput):
        return store.create_skill(value)

    @application.put("/api/v1/agent-profile", response_model=AgentProfile)
    def save_agent_profile(value: AgentProfileInput):
        return store.save_agent_profile(value)

    @application.post("/api/v1/agent/preview", response_model=ContextPreview)
    def preview(value: PreviewInput):
        return preview_context(store.snapshot(), value)

    @application.post("/api/v1/campaigns", status_code=201, response_model=Campaign)
    def create_campaign(value: CampaignInput):
        return store.create_campaign(value)

    @application.get("/api/v1/ai-settings/capability")
    def ai_probe_capability():
        return {"outbound_enabled": ai_probe.request_authority().outbound_enabled}

    @application.post("/api/v1/ai-settings/test")
    async def ai_probe_connection(request: Request):
        if not ai_probe.request_authority().outbound_enabled:
            raise DraftError("AI_CONNECTION_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(AI_OUTBOUND, "AI_OUTBOUND_BUSY", ai_probe.handle,
                              store, body, "connection")

    @application.post("/api/v1/ai-settings/models")
    async def ai_probe_models(request: Request):
        if not ai_probe.request_authority().outbound_enabled:
            raise DraftError("AI_CONNECTION_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(AI_OUTBOUND, "AI_OUTBOUND_BUSY", ai_probe.handle,
                              store, body, "models")

    @application.post("/api/v1/ai/inference")
    async def ai_infer(request: Request):
        if not runtime.admitted("DDOSPECTOR_AI_OUTBOUND"):
            raise DraftError("AI_INFER_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(AI_OUTBOUND, "AI_OUTBOUND_BUSY", ai_inference.handle, store, body)

    @application.post("/api/v1/mcp/servers/{server_id}/connect")
    async def mcp_connect(server_id: str, request: Request):
        if not runtime.admitted("DDOSPECTOR_MCP_OUTBOUND"):
            raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(MCP_OUTBOUND, "MCP_OUTBOUND_BUSY", mcp_broker.handle,
                              store, body, server_id, confirmations)

    @application.post("/api/v1/mcp/servers/{server_id}/validate")
    async def mcp_validate(server_id: str, request: Request):
        if not runtime.admitted("DDOSPECTOR_MCP_OUTBOUND"):
            raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
        body = await request.body()
        return await run_in_threadpool(
            mcp_broker.validate_connect, store, body, server_id, confirmations
        )

    @application.post("/api/v1/operator-confirmations/{validation_id}")
    async def operator_confirm(validation_id: str, request: Request):
        body = await request.body()
        if len(body) > 1024:
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        try:
            value = strict_json(body)
        except (ValueError, RecursionError, UnicodeError):
            raise DraftError("OPERATOR_CONFIRMATION_INVALID") from None
        if not isinstance(value, dict) or set(value) != {"confirmed", "confirmed_by"}:
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        return confirmations.confirm(
            validation_id,
            confirmed=value["confirmed"],
            confirmed_by=value["confirmed_by"],
        )

    @application.post("/api/v1/mcp/servers/{server_id}/tools/validate")
    async def mcp_tool_validate(server_id: str, request: Request):
        if not runtime.admitted("DDOSPECTOR_MCP_OUTBOUND"):
            raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
        body = await request.body()
        return await run_in_threadpool(
            mcp_broker.validate_tool_call, store, body, server_id, confirmations
        )

    @application.post("/api/v1/mcp/servers/{server_id}/tools/call")
    async def mcp_tool_call(server_id: str, request: Request):
        if not runtime.admitted("DDOSPECTOR_MCP_OUTBOUND"):
            raise DraftError("MCP_CONNECTION_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(
            MCP_OUTBOUND,
            "MCP_OUTBOUND_BUSY",
            mcp_broker.handle_tool_call,
            store,
            body,
            server_id,
            confirmations,
        )

    @application.post("/api/v1/live/preflight")
    async def live_preflight(request: Request):
        if not runtime.admitted("DDOSPECTOR_LIVE_OUTBOUND"):
            raise DraftError("LIVE_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(LIVE_OUTBOUND, "LIVE_BUSY", live_api.preflight, body)

    @application.post("/api/v1/live/validate")
    async def live_validate(request: Request):
        if not runtime.admitted("DDOSPECTOR_LIVE_OUTBOUND"):
            raise DraftError("LIVE_NOT_AVAILABLE")
        body = await request.body()
        return await run_in_threadpool(partial(
            live_api.validate_execution,
            body,
            confirmations,
            request.headers.get("x-ddospector-confirmed-by"),
        ))

    @application.delete("/api/v1/live/preflight/{state_ref}")
    async def discard_live_preflight(state_ref: str, request: Request):
        if not runtime.admitted("DDOSPECTOR_LIVE_OUTBOUND"):
            raise DraftError("LIVE_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(
            LIVE_OUTBOUND,
            "LIVE_BUSY",
            live_api.discard,
            body,
            state_ref,
        )

    @application.post("/api/v1/runs")
    async def execute_live_run(request: Request):
        if not runtime.admitted("DDOSPECTOR_LIVE_OUTBOUND"):
            raise DraftError("LIVE_NOT_AVAILABLE")
        body = await request.body()
        return await _bounded(LIVE_OUTBOUND, "LIVE_BUSY", live_api.execute, body, confirmations)

    @application.post("/api/v1/agent/execute")
    def deny_agent_execution():
        return error_response("AGENT_EXECUTION_NOT_AVAILABLE")

    application.include_router(scenario_router(scenarios))
    application.include_router(chat_router(chat))
    application.include_router(tool_router(chat))
    application.include_router(runs)
    application.include_router(evidence_router())
    application.include_router(project_router(scenarios, access))
    # FastAPI 0.143 builds included-route Pydantic fields on the first request.
    # Materialize them while the process-wide construction lock still protects
    # warning contexts; serving requests must be read-only with respect to routes.
    application.openapi()
    return application


app = create_app()
