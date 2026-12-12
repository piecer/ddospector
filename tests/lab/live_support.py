"""Synthetic prerequisites for the LIVE vertical tests; never an operator decision issuer."""

import hashlib
import json
from time import time_ns

from aiddos.lab import live_gate, profile

SITE = dict(site_id="fixture-site", dut_id="fixture-dut", sink_id="fixture-sink",
            isolation_ref="fixture-isolation")


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def confirmed(raw):
    return hashlib.sha256(raw).hexdigest()


def gate(*, owned_targets, approved_total_requests, site=None, decided_unix_ms=None):
    now = int(time_ns() // 1_000_000) if decided_unix_ms is None else decided_unix_ms
    value = dict(
        schema_version=1, kind="LIVE_GATE", m3_accepted=True,
        m5_passed=list(live_gate.M5_ITEMS), decision_ref="DEC-fixture-0001",
        decided_unix_ms=now, site=dict(SITE if site is None else site),
        owned_targets=list(owned_targets),
        approved_total_requests=approved_total_requests,
        stage_order=list(live_gate.STAGE_ORDER),
    )
    raw = canonical(value)
    return raw, confirmed(raw)


def instrument(*, accepted_unix_ms=None, site=None):
    now = int(time_ns() // 1_000_000) if accepted_unix_ms is None else accepted_unix_ms
    value = dict(schema_version=1, kind="INSTRUMENT_ACCEPTANCE",
                 site=dict(SITE if site is None else site),
                 instrument_ref="fixture-instrument", accepted_by="operator-fixture",
                 accepted_unix_ms=now, test_load_allowed=True)
    return canonical(value)


def policy(**updates):
    value = dict(profile_id="tcpreplay-policy", ip_version=4, protocol="TCP",
                 expected_action="ALLOW", delivery_expectation="ALLOW",
                 detection_required=False, minimum_delivery_pct=90, maximum_delivery_pct=100,
                 evidence_requirements=["ingress_pcap", "egress_pcap"])
    value.update(updates)
    return value


def service_profile(port, *, body=b"", **budget):
    value = profile.template()
    value["target"].update(connect_ipv4="127.0.0.1", port=port, scheme="http",
                           http_host="localhost", path="/baseline", ca_file=None)
    value["source"].update(bind_ipv4="127.0.0.1", interface="lo")
    value["expected"].update(http_status=200, body_sha256=hashlib.sha256(body).hexdigest())
    value["budget"].update(max_attempts=1, min_interval_ms=1000, concurrency=1,
                           request_timeout_ms=3000, overall_timeout_ms=30000, retries=0)
    value["budget"].update(budget)
    raw = profile.canonical(value)
    return raw, confirmed(raw)
