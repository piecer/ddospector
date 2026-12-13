"""Fail-closed process authorities exposed as runtime facts, never approvals.

These flags only admit the corresponding request path. Per-request decisions, confirmations,
profiles, credentials, scopes and budgets remain mandatory at their own boundaries.
"""

import os


def admitted(name: str) -> bool:
    """Only the exact value ``1`` is admitted; every other value is closed."""
    return os.environ.get(name) == "1"


def capabilities() -> dict[str, bool]:
    live = admitted("DDOSPECTOR_LIVE_OUTBOUND")
    mcp = admitted("DDOSPECTOR_MCP_OUTBOUND")
    return {
        "draft_editing": True,
        "context_preview": True,
        "live_execution": live,
        "test_load": live,
        "deterministic_verdict": live,
        "mcp_connect": mcp,
        "mcp_tool_call": mcp,
        "llm_inference": admitted("DDOSPECTOR_AI_OUTBOUND"),
    }


def mode() -> str:
    values = capabilities()
    return (
        "OPERATOR_GATED_OUTBOUND"
        if any(values[name] for name in ("live_execution", "mcp_connect", "llm_inference"))
        else "OFFLINE"
    )
