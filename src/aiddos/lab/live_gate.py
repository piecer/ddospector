"""Closed LIVE gate document: the operator's decision, not a code default.

Nothing here can create a gate, copy a validation result into a confirmation, or open
the LIVE path. Without a separately confirmed gate document the LIVE path stays refused,
and a recorded decision can never be revalidated into a fresh approval.
"""

import hashlib
import ipaddress
import json
import re
from time import time_ns

MAX_GATE_BYTES = 4096
MAX_GATE_AGE_MS = 3600000
MAX_OWNED_TARGETS = 16
MAX_APPROVED_TOTAL_REQUESTS = 50
M3_ITEM = "M3"
M5_ITEMS = ("M5-1", "M5-2", "M5-3", "M5-4", "M5-5")
STAGE_ORDER = ("BASELINE", "TEST_LOAD", "MONITOR", "RECOVERY")

SITE_KEYS = {"site_id", "dut_id", "sink_id", "isolation_ref"}
ROOT_KEYS = {
    "schema_version", "kind", "m3_accepted", "m5_passed", "decision_ref",
    "decided_unix_ms", "site", "owned_targets", "approved_total_requests",
    "stage_order",
}

_CODES = frozenset({
    "LIVE_NOT_AVAILABLE", "INVALID_GATE", "GATE_TOO_LARGE", "GATE_NOT_CONFIRMED",
    "GATE_CONFIRMATION_MISMATCH", "LIVE_GATE_INCOMPLETE", "LIVE_TARGET_NOT_OWNED",
    "LIVE_GATE_STALE", "GATE_BINDING_MISMATCH", "GATE_PATH_INVALID",
    "GATE_PATH_IO_ERROR", "GATE_NOT_REGULAR_FILE",
})


class GateError(Exception):
    """Closed, sanitized refusal; the raw document content is never carried out."""

    def __init__(self, code):
        self.code = code if type(code) is str and code in _CODES else "INVALID_GATE"
        super().__init__(self.code)

    def __str__(self):
        return self.code


def _invalid(*_args):
    raise ValueError("INVALID_GATE")


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _invalid()
        result[key] = value
    return result


def _keys(value, expected):
    if type(value) is not dict or len(value) != len(expected) or value.keys() != expected:
        _invalid()


def _integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        _invalid()


def _digest(value):
    return type(value) is str and re.fullmatch("[0-9a-f]{64}", value) is not None


def _token(value, maximum=64):
    if (type(value) is not str or not 1 <= len(value) <= maximum
            or re.fullmatch(rf"[A-Za-z0-9][A-Za-z0-9_.-]{{0,{maximum - 1}}}", value) is None):
        _invalid()


def _site(value):
    _keys(value, SITE_KEYS)
    for token in value.values():
        _token(token)
    if value["dut_id"] == value["sink_id"]:
        _invalid()
    return dict(value)


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def parse(raw: bytes) -> dict:
    """Decode only bounded exact bytes; no default, no inference, no approval minting."""
    if type(raw) is not bytes:
        raise GateError("INVALID_GATE")
    if len(raw) > MAX_GATE_BYTES:
        raise GateError("GATE_TOO_LARGE")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_object,
                           parse_float=_invalid, parse_constant=_invalid)
        _keys(value, ROOT_KEYS)
        _integer(value["schema_version"], 1, 1)
        if value["kind"] != "LIVE_GATE":
            _invalid()
        if value["m3_accepted"] is not True:
            raise GateError("LIVE_GATE_INCOMPLETE")
        passed = value["m5_passed"]
        if not isinstance(passed, list) or len(passed) != len(M5_ITEMS):
            raise GateError("LIVE_GATE_INCOMPLETE")
        seen = sorted(passed)
        for item in passed:
            if item not in M5_ITEMS:
                raise GateError("LIVE_GATE_INCOMPLETE")
        if seen != sorted(M5_ITEMS):
            raise GateError("LIVE_GATE_INCOMPLETE")
        _token(value["decision_ref"], 64)
        _integer(value["decided_unix_ms"], 0, (1 << 63) - 1)
        site = _site(value["site"])
        targets = value["owned_targets"]
        if not isinstance(targets, list) or not 1 <= len(targets) <= MAX_OWNED_TARGETS:
            _invalid()
        owned = []
        for address in targets:
            if type(address) is not str:
                _invalid()
            parsed = ipaddress.IPv4Address(address)
            if str(parsed) != address or parsed.is_unspecified or parsed.is_multicast:
                _invalid()
            owned.append(address)
        _integer(value["approved_total_requests"], 1, MAX_APPROVED_TOTAL_REQUESTS)
        stages = value["stage_order"]
        if not isinstance(stages, list) or list(stages) != list(STAGE_ORDER):
            _invalid()
    except GateError:
        raise
    except (ValueError, UnicodeError, RecursionError):
        raise GateError("INVALID_GATE") from None
    return dict(
        schema_version=value["schema_version"], kind=value["kind"],
        m3_accepted=True, m5_passed=list(M5_ITEMS), decision_ref=value["decision_ref"],
        decided_unix_ms=value["decided_unix_ms"], site=site,
        owned_targets=sorted(set(owned)),
        approved_total_requests=value["approved_total_requests"],
        gate_sha256=hashlib.sha256(_canonical(value)).hexdigest(),
    )


def read_gate(path: str) -> bytes:
    """Read-only, absolute, regular-file, final-component no-follow; never writes."""
    if (type(path) is not str or not 1 <= len(path) <= 4096
            or not path.startswith("/") or "\x00" in path):
        raise GateError("GATE_PATH_INVALID")
    try:
        with open(path, "rb") as handle:
            return handle.read(MAX_GATE_BYTES + 1)
    except OSError:
        raise GateError("GATE_PATH_IO_ERROR") from None


def evaluate(raw: bytes, *, confirmed_gate_sha256, profile_sha256, site_binding,
             target_ipv4, now_ms=None):
    """Refusal order: bytes -> confirmation -> binding -> completeness -> ownership -> age.

    The confirmation is a separately supplied value; the parsed digest is never copied
    into a confirmation. A site binding is an operator declaration match only.
    """
    if raw is None:
        raise GateError("LIVE_NOT_AVAILABLE")
    gate = parse(raw)
    if confirmed_gate_sha256 is None:
        raise GateError("GATE_NOT_CONFIRMED")
    if not _digest(confirmed_gate_sha256) or confirmed_gate_sha256 != gate["gate_sha256"]:
        raise GateError("GATE_CONFIRMATION_MISMATCH")
    if site_binding is None or type(site_binding) is not dict:
        raise GateError("GATE_BINDING_MISMATCH")
    site = dict(site_binding)
    if site != gate["site"]:
        raise GateError("GATE_BINDING_MISMATCH")
    if not _digest(profile_sha256) or profile_sha256 == gate["gate_sha256"]:
        raise GateError("GATE_BINDING_MISMATCH")
    if type(target_ipv4) is not str:
        raise GateError("GATE_TARGET_NOT_OWNED")
    address = ipaddress.IPv4Address(target_ipv4)
    if str(address) != target_ipv4 or target_ipv4 not in gate["owned_targets"]:
        raise GateError("LIVE_TARGET_NOT_OWNED")
    now = time_ns() // 1_000_000 if now_ms is None else now_ms
    if now < gate["decided_unix_ms"]:
        raise GateError("LIVE_GATE_STALE")
    if now - gate["decided_unix_ms"] > MAX_GATE_AGE_MS:
        raise GateError("LIVE_GATE_STALE")
    return dict(
        schema_version=1, status="LIVE_GATE_ACCEPTED", gate_sha256=gate["gate_sha256"],
        decision_ref=gate["decision_ref"], decided_unix_ms=gate["decided_unix_ms"],
        profile_sha256=profile_sha256, site=site, owned_target=target_ipv4,
        stage_order=list(STAGE_ORDER),
        approved_total_requests=gate["approved_total_requests"],
        network_io_performed=False, site_verified=False,
        execution_decided_by_operator=True, gate_can_mint_verdict=False,
    )
