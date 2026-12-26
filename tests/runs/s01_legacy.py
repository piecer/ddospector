"""A01 closed-app expectations. Tooling checks the route and denial tables against S01."""

DENIALS = {
    "/api/v1/runs": "LIVE_NOT_AVAILABLE",
    "/api/v1/agent/execute": "AGENT_EXECUTION_NOT_AVAILABLE",
    "/api/v1/ai-settings/test": "AI_CONNECTION_NOT_AVAILABLE",
    "/api/v1/ai-settings/models": "AI_CONNECTION_NOT_AVAILABLE",
}

# D3: only the LIVE refusal text differs from S01. Never accept both texts.
CLOSED_RESPONSES = {
    "LIVE_NOT_AVAILABLE": (409, "LIVE execution requires the operator runtime authority."),
    "AGENT_EXECUTION_NOT_AVAILABLE": (
        409,
        "Agent execution is unavailable; preview is not inference.",
    ),
    "AI_CONNECTION_NOT_AVAILABLE": (
        409,
        "AI connection tests and model discovery are unavailable in this draft workspace.",
    ),
}

INHERITED = (
    ("GET", "/api/v1/health"),
    ("GET", "/api/v1/workspace"),
    ("GET", "/api/v1/ai-settings"),
    ("GET", "/api/v1/scenarios"),
    ("GET", "/api/v1/scenarios/{scenario_id}"),
    ("POST", "/api/v1/targets"),
    ("POST", "/api/v1/mcp-servers"),
    ("POST", "/api/v1/skills"),
    ("POST", "/api/v1/agent/preview"),
    ("POST", "/api/v1/campaigns"),
    ("POST", "/api/v1/scenarios"),
    ("PUT", "/api/v1/agent-profile"),
    ("PUT", "/api/v1/ai-settings"),
    ("PUT", "/api/v1/scenarios/{scenario_id}"),
    *(("POST", path) for path in DENIALS),
)
