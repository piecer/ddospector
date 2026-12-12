"""LIVE gate refusals: the gate is operator data, and code cannot manufacture it."""

import pytest
from live_support import SITE, canonical, confirmed, gate

from aiddos.lab import live_gate


def evaluate(raw, confirmation, profile_sha, binding, target, now_ms=None):
    return live_gate.evaluate(raw, confirmed_gate_sha256=confirmation,
                              profile_sha256=profile_sha, site_binding=binding,
                              target_ipv4=target, now_ms=now_ms)


def refuse(code, call):
    with pytest.raises(live_gate.GateError) as caught:
        call()
    assert caught.value.code == code
    assert caught.value.__cause__ is None
    return caught.value


def test_missing_gate_stays_refused():
    refuse("LIVE_NOT_AVAILABLE", lambda: evaluate(None, "a" * 64, "b" * 64, SITE, "127.0.0.1"))


def test_gate_without_a_separate_confirmation_is_not_an_approval():
    raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
    refuse("GATE_NOT_CONFIRMED", lambda: evaluate(raw, None, "b" * 64, SITE, "127.0.0.1"))
    refuse("GATE_CONFIRMATION_MISMATCH",
           lambda: evaluate(raw, "a" * 64, "b" * 64, SITE, "127.0.0.1"))
    accepted = evaluate(raw, digest, "b" * 64, SITE, "127.0.0.1")
    assert accepted["status"] == "LIVE_GATE_ACCEPTED"
    # The accepted result carries the decision reference only; it is not an approval body.
    assert accepted["gate_can_mint_verdict"] is False
    assert accepted["network_io_performed"] is False
    assert accepted["site_verified"] is False
    assert accepted["execution_decided_by_operator"] is True
    assert "PRIVATE_SENTINEL" not in str(accepted)


def test_incomplete_decision_cannot_open_the_path():
    raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
    value = canonical({"schema_version": 1, "kind": "LIVE_GATE", "m3_accepted": False,
                       "m5_passed": list(live_gate.M5_ITEMS), "decision_ref": "DEC-1",
                       "decided_unix_ms": 1, "site": dict(SITE),
                       "owned_targets": ["127.0.0.1"], "approved_total_requests": 3,
                       "stage_order": list(live_gate.STAGE_ORDER)})
    assert value
    # Rebuild with the operator flag false and with one M5 item dropped.
    def rebuild(**updates):
        base = dict(schema_version=1, kind="LIVE_GATE", m3_accepted=True,
                    m5_passed=list(live_gate.M5_ITEMS), decision_ref="DEC-1",
                    decided_unix_ms=1000, site=dict(SITE), owned_targets=["127.0.0.1"],
                    approved_total_requests=3, stage_order=list(live_gate.STAGE_ORDER))
        base.update(updates)
        raw_value = canonical(base)
        return raw_value, confirmed(raw_value)

    refuse("LIVE_GATE_INCOMPLETE",
           lambda: evaluate(*(rebuild(m3_accepted=False)), "b" * 64, SITE, "127.0.0.1"))
    refuse("LIVE_GATE_INCOMPLETE",
           lambda: evaluate(*(rebuild(m3_accepted="true")), "b" * 64, SITE, "127.0.0.1"))
    refuse("LIVE_GATE_INCOMPLETE",
           lambda: evaluate(*(rebuild(m5_passed=list(live_gate.M5_ITEMS)[:4])),
                            "b" * 64, SITE, "127.0.0.1"))
    refuse("LIVE_GATE_INCOMPLETE",
           lambda: evaluate(*(rebuild(m5_passed=["M5-1", "M5-2", "M5-3", "M5-4", "M3"])),
                            "b" * 64, SITE, "127.0.0.1"))
    assert digest == confirmed(raw)


def test_target_outside_the_operated_scope_is_refused():
    raw, digest = gate(owned_targets=["10.0.0.2"], approved_total_requests=3)
    refuse("LIVE_TARGET_NOT_OWNED", lambda: evaluate(raw, digest, "b" * 64, SITE, "127.0.0.1"))
    refuse("LIVE_TARGET_NOT_OWNED", lambda: evaluate(raw, digest, "b" * 64, SITE, "10.0.0.3"))
    assert evaluate(raw, digest, "b" * 64, SITE, "10.0.0.2")["owned_target"] == "10.0.0.2"


def test_gate_age_and_future_decision_are_refused():
    raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=3,
                       decided_unix_ms=1000)
    now = 1000 + live_gate.MAX_GATE_AGE_MS + 1
    refuse("LIVE_GATE_STALE", lambda: evaluate(raw, digest, "b" * 64, SITE, "127.0.0.1", now))
    refuse("LIVE_GATE_STALE", lambda: evaluate(raw, digest, "b" * 64, SITE, "127.0.0.1", 999))
    accepted = evaluate(raw, digest, "b" * 64, SITE, "127.0.0.1", 1000)
    assert accepted["decision_ref"] == "DEC-fixture-0001"


def test_binding_and_shape_refusals():
    raw, digest = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
    other = dict(SITE, site_id="other-site")
    refuse("GATE_BINDING_MISMATCH", lambda: evaluate(raw, digest, "b" * 64, other, "127.0.0.1"))
    refuse("GATE_BINDING_MISMATCH", lambda: evaluate(raw, digest, "b" * 64, None, "127.0.0.1"))
    refuse("GATE_BINDING_MISMATCH", lambda: evaluate(raw, digest, digest, SITE, "127.0.0.1"))
    refuse("GATE_TOO_LARGE", lambda: evaluate(b"x" * (live_gate.MAX_GATE_BYTES + 1),
                                              digest, "b" * 64, SITE, "127.0.0.1"))
    refuse("INVALID_GATE", lambda: evaluate("not-bytes", digest, "b" * 64, SITE, "127.0.0.1"))
    refuse("INVALID_GATE", lambda: evaluate(b"[]", digest, "b" * 64, SITE, "127.0.0.1"))
    bad = canonical(dict(schema_version=1, kind="LIVE_GATE", m3_accepted=True,
                         m5_passed=list(live_gate.M5_ITEMS), decision_ref="DEC-1",
                         decided_unix_ms=1000, site=dict(SITE),
                         owned_targets=["127.0.0.1"], approved_total_requests=0,
                         stage_order=list(live_gate.STAGE_ORDER)))
    refuse("INVALID_GATE", lambda: evaluate(bad, confirmed(bad), "b" * 64, SITE, "127.0.0.1"))
    noncanonical = b'{"schema_version":1,"kind":"LIVE_GATE"}'
    refuse("INVALID_GATE", lambda: evaluate(noncanonical, confirmed(noncanonical),
                                            "b" * 64, SITE, "127.0.0.1"))


def test_read_gate_is_read_only_and_regular_file_only(tmp_path):
    raw, _ = gate(owned_targets=["127.0.0.1"], approved_total_requests=3)
    path = tmp_path / "gate.json"
    path.write_bytes(raw)
    assert live_gate.read_gate(str(path)) == raw
    refuse("GATE_PATH_INVALID", lambda: live_gate.read_gate("relative/gate.json"))
    refuse("GATE_PATH_IO_ERROR", lambda: live_gate.read_gate(str(tmp_path / "absent.json")))
    refuse("GATE_PATH_IO_ERROR", lambda: live_gate.read_gate(str(tmp_path)))
