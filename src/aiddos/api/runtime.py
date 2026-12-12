"""Fail-closed process authorities exposed as runtime facts, never approvals.

These flags only admit the corresponding request path. Per-request decisions, confirmations,
profiles, credentials, scopes and budgets remain mandatory at their own boundaries.
"""

import os


def admitted(name: str) -> bool:
    """Only the exact value ``1`` is admitted; every other value is closed."""
    return os.environ.get(name) == "1"


def capabilities() -> dict[str, bool]:
    return {
        "draft_editing": True,
        "context_preview": True,
        "live_execution": admitted("DDOSPECTOR_LIVE_OUTBOUND"),
        "mcp_connect": admitted("DDOSPECTOR_MCP_OUTBOUND"),
        "llm_inference": admitted("DDOSPECTOR_AI_OUTBOUND"),
    }


def mode() -> str:
    values = capabilities()
    return (
        "OPERATOR_GATED_OUTBOUND"
        if any(values[name] for name in ("live_execution", "mcp_connect", "llm_inference"))
        else "OFFLINE"
    )
