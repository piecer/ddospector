"""Operator confirmation receipts bind validated bytes without manual SHA input."""

import pytest

from aiddos.api.errors import DraftError
from aiddos.api.operator_confirmation import ConfirmationRegistry


def test_validation_requires_explicit_operator_confirmation_and_is_one_time():
    registry = ConfirmationRegistry(limit=4, ttl_ms=1000, clock=lambda: 100)
    validated = registry.validate(
        kind="MCP_CONNECT",
        binding="a" * 64,
        summary={"server_id": "server-1", "endpoint": "http://127.0.0.1:5199/mcp"},
    )
    assert validated == {
        "status": "VALIDATED",
        "validation_id": validated["validation_id"],
        "kind": "MCP_CONNECT",
        "summary": {"server_id": "server-1", "endpoint": "http://127.0.0.1:5199/mcp"},
        "expires_unix_ms": 1100,
        "confirmation_required": True,
    }
    assert "a" * 64 not in repr(validated)

    with pytest.raises(DraftError) as missing:
        registry.confirm(validated["validation_id"], confirmed=False, confirmed_by="operator")
    assert missing.value.code == "OPERATOR_CONFIRMATION_REQUIRED"

    receipt = registry.confirm(
        validated["validation_id"], confirmed=True, confirmed_by="operator"
    )
    assert receipt["status"] == "CONFIRMED"
    assert receipt["kind"] == "MCP_CONNECT"
    assert len(receipt["confirmation_token"]) >= 32
    assert receipt["confirmed_by"] == "operator"
    assert registry.consume(
        receipt["confirmation_token"], kind="MCP_CONNECT", binding="a" * 64
    ) is None
    with pytest.raises(DraftError) as replay:
        registry.consume(
            receipt["confirmation_token"], kind="MCP_CONNECT", binding="a" * 64
        )
    assert replay.value.code == "OPERATOR_CONFIRMATION_INVALID"


def test_confirmation_is_bound_to_kind_bytes_and_expiry():
    now = [200]
    registry = ConfirmationRegistry(limit=2, ttl_ms=10, clock=lambda: now[0])
    validated = registry.validate(kind="LIVE_EXECUTE", binding="b" * 64, summary={})
    token = registry.confirm(
        validated["validation_id"], confirmed=True, confirmed_by="operator"
    )["confirmation_token"]
    with pytest.raises(DraftError) as mismatch:
        registry.consume(token, kind="MCP_CONNECT", binding="b" * 64)
    assert mismatch.value.code == "OPERATOR_CONFIRMATION_MISMATCH"
    assert registry.consume(token, kind="LIVE_EXECUTE", binding="b" * 64) is None

    validated = registry.validate(kind="LIVE_EXECUTE", binding="c" * 64, summary={})
    token = registry.confirm(
        validated["validation_id"], confirmed=True, confirmed_by="operator"
    )["confirmation_token"]
    now[0] = 210
    with pytest.raises(DraftError) as expired:
        registry.consume(token, kind="LIVE_EXECUTE", binding="c" * 64)
    assert expired.value.code == "OPERATOR_CONFIRMATION_EXPIRED"


def test_invalid_unicode_operator_identity_does_not_consume_validation():
    registry = ConfirmationRegistry(limit=2, ttl_ms=1000, clock=lambda: 100)
    validated = registry.validate(kind="LIVE_EXECUTE", binding="d" * 64, summary={})

    with pytest.raises(DraftError) as invalid:
        registry.confirm(
            validated["validation_id"], confirmed=True, confirmed_by="\ud800"
        )

    assert invalid.value.code == "OPERATOR_CONFIRMATION_INVALID"
    receipt = registry.confirm(
        validated["validation_id"], confirmed=True, confirmed_by="operator"
    )
    assert receipt["confirmed_by"] == "operator"


def test_expected_operator_identity_is_checked_without_consuming_validation():
    registry = ConfirmationRegistry(limit=2, ttl_ms=1000, clock=lambda: 100)
    validated = registry.validate(
        kind="MCP_CONNECT",
        binding="e" * 64,
        summary={},
        expected_confirmed_by="operator-a",
    )
    with pytest.raises(DraftError) as mismatch:
        registry.confirm(
            validated["validation_id"], confirmed=True, confirmed_by="operator-b"
        )
    assert mismatch.value.code == "OPERATOR_CONFIRMATION_MISMATCH"

    receipt = registry.confirm(
        validated["validation_id"], confirmed=True, confirmed_by="operator-a"
    )
    assert receipt["confirmed_by"] == "operator-a"
