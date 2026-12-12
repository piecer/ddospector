"""FastAPI application wiring."""

from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException

from aiddos.runs.lifetime import lifespan
from aiddos.startup import startup_setting

from . import ai_inference, ai_probe, mcp_broker
from .boundary import LOCAL_ACCESS, DevelopmentBoundary
from .chat import chat_router
from .chat_runtime import ChatRuntime
from .chat_tool_routes import tool_router
from .construction import serialized
from .dev_access import development_access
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
from .preview import preview_context
from .runs import runs_router
from .scenario_store import ScenarioStore
from .scenarios import scenario_router
from .store import DraftStore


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
        return {"status": "ok", "version": "0.1.0-ui", "mode": "OFFLINE"}

    @application.get("/api/v1/ai-settings", response_model=AISettingsSnapshot)
    def ai_settings():
        return store.ai_snapshot()

    @application.put("/api/v1/ai-settings", response_model=AISettingsSnapshot)
    def save_ai_settings(value: AISettingsInput):
        return store.save_ai_settings(value)

    @application.get("/api/v1/workspace")
    def workspace():
        return store.snapshot()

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
        return {"outbound_enabled": ai_probe.authority().outbound_enabled}

    @application.post("/api/v1/ai-settings/test")
    async def ai_probe_connection(request: Request):
        return ai_probe.handle(store, await request.body(), "connection")

    @application.post("/api/v1/ai-settings/models")
    async def ai_probe_models(request: Request):
        return ai_probe.handle(store, await request.body(), "models")

    @application.post("/api/v1/ai/inference")
    async def ai_infer(request: Request):
        return ai_inference.handle(store, await request.body())

    @application.post("/api/v1/mcp/servers/{server_id}/connect")
    async def mcp_connect(server_id: str, request: Request):
        return mcp_broker.handle(store, await request.body())

    @application.post("/api/v1/mcp/servers/{server_id}/tools/call")
    def deny_mcp_tool_call(server_id: str):
        return error_response("MCP_TOOL_CALL_NOT_AVAILABLE")

    @application.post("/api/v1/runs")
    def deny_run():
        return error_response("LIVE_NOT_AVAILABLE")

    @application.post("/api/v1/agent/execute")
    def deny_agent_execution():
        return error_response("AGENT_EXECUTION_NOT_AVAILABLE")

    application.include_router(scenario_router(scenarios))
    application.include_router(chat_router(chat))
    application.include_router(tool_router(chat))
    application.include_router(runs)
    application.include_router(evidence_router())
    # FastAPI 0.143 builds included-route Pydantic fields on the first request.
    # Materialize them while the process-wide construction lock still protects
    # warning contexts; serving requests must be read-only with respect to routes.
    application.openapi()
    return application


app = create_app()
