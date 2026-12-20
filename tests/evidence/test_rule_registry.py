"""Registry dispatch: recorded capture bytes still decide, and no verdict is minted."""
import pytest

from aiddos.api.errors import DraftError
from aiddos.api.scenarios import canonical
from aiddos.evidence import rules
from aiddos.evidence.analysis import analyze
from aiddos.evidence.samples import make_sample


def policy(**change):
    value = {"profile_id": "tcpreplay-policy", "ip_version": 4, "protocol": "TCP",
            "expected_action": "ALLOW", "delivery_expectation": "ALLOW",
            "detection_required": False, "detection_deadline_ms": None,
            "minimum_delivery_pct": 95, "maximum_delivery_pct": 100,
            "evidence_requirements": ["ingress_pcap", "egress_pcap", "service_probe"]}
    value.update(change)
    return value


def legacy(policy, coverage, captures, facts):
    """The behaviour the recorded corpora were produced with, recomputed independently."""
    issues = []
    if not (policy["profile_id"] == "tcpreplay-policy" and policy["ip_version"] == 4
            and policy["protocol"] == "TCP" and policy["expected_action"] == "ALLOW"
            and policy["delivery_expectation"] == "ALLOW" and not policy["detection_required"]):
        issues.append("UNSUPPORTED_SCENARIO")
    if coverage != "COMPLETE_SYNTHETIC":
        issues.append("CAPTURE_COVERAGE_UNKNOWN")
    if captures["ingress"]["packet_count"] == 0:
        issues.append("NO_INGRESS_RECORDS")
    outcome = "UNKNOWN"
    if not issues and facts is not None:
        n = captures["ingress"]["packet_count"]
        m = facts["matched_packets"]
        outcome = ("SATISFIED" if policy["minimum_delivery_pct"] * n <= 100 * m
                   <= policy["maximum_delivery_pct"] * n else "VIOLATED")
    return issues, outcome


def block_policy(**change):
    return policy(profile_id="tcpreplay-policy", expected_action="BLOCK",
                  delivery_expectation="BLOCK", minimum_delivery_pct=0,
                  maximum_delivery_pct=0, **change)


@pytest.mark.parametrize("sample", ("complete", "violation", "unknown"))
def test_recorded_capture_rule_still_decides(sample):
    pair = make_sample(sample)
    result = analyze(pair.ingress, pair.egress, policy())
    assert rules.rule_for(policy()) == "TCP_ALLOW_CAPTURE_V1"
    assert (result["issues"], result["outcome"]) == legacy(
        policy(), result["coverage"], result["captures"], result["facts"])
    assert (result["issues"], result["outcome"]) == rules.evaluate(
        "TCP_ALLOW_CAPTURE_V1", policy(), result["coverage"], result["captures"], result["facts"])


def test_zero_delivery_expectation_is_executed_from_facts():
    violation = make_sample("violation")
    result = analyze(violation.ingress, violation.egress, block_policy())
    # Nine of ten fingerprints still reached the egress side: zero delivery is violated.
    assert result["facts"]["matched_packets"] == 9
    assert rules.evaluate("TCP_BLOCK_EXPECTATION_V1", block_policy(),
                          result["coverage"], result["captures"], result["facts"]) == (
        [], "VIOLATED")
    # Criterion arithmetic on a zero-match record set; the facts are supplied, not asserted.
    zero = dict(result["facts"], matched_packets=0,
                unmatched_ingress_packets=result["facts"]["matched_packets"])
    assert rules.evaluate("TCP_BLOCK_EXPECTATION_V1", block_policy(),
                          result["coverage"], result["captures"], zero) == ([], "SATISFIED")
    # An unverified coverage cannot be upgraded into a satisfied criterion.
    assert rules.evaluate("TCP_BLOCK_EXPECTATION_V1", block_policy(), "UNKNOWN",
                          result["captures"], result["facts"]) == (
        ["CAPTURE_COVERAGE_UNKNOWN"], "UNKNOWN")


def test_registry_is_closed_and_selects_one_rule():
    with pytest.raises(DraftError) as caught:
        rules.evaluate("HTTP_ANYTHING_V1", policy(), "COMPLETE_SYNTHETIC",
                       {"ingress": {"packet_count": 1}}, {"matched_packets": 1})
    assert caught.value.code == "EVIDENCE_RULE_UNKNOWN"
    assert rules.RULES.keys() == set(rules.RULE_ORDER) and len(rules.RULE_ORDER) == 3
    assert rules.rule_for(policy(expected_action="ALERT", detection_required=True,
                                 detection_deadline_ms=100,
                                 evidence_requirements=["ingress_pcap", "egress_pcap",
                                                       "dut_events"])) == "DETECTION_EXPECTATION_V1"
    assert rules.rule_for(policy(protocol="UDP")) is None
    assert rules.evaluate(None, policy(protocol="UDP"), "COMPLETE_SYNTHETIC",
                          {"ingress": {"packet_count": 1}}, {"matched_packets": 1}) == (
        ["UNSUPPORTED_SCENARIO"], "UNKNOWN")
    assert {"UNSUPPORTED_SCENARIO", "CAPTURE_COVERAGE_UNKNOWN",
            "NO_INGRESS_RECORDS"} == rules.ISSUES


def test_facts_are_not_reshaped_by_declared_expectations():
    pair = make_sample("violation")
    observed = analyze(pair.ingress, pair.egress, policy())
    judged = analyze(pair.ingress, pair.egress, policy(minimum_delivery_pct=90))
    assert observed["facts"] == judged["facts"] and observed["captures"] == judged["captures"]
    assert observed["outcome"] == "VIOLATED" and judged["outcome"] == "SATISFIED"
    table = rules.criteria(policy(), observed["coverage"], observed["captures"],
                           observed["facts"], {"ingress_pcap": observed["captures"]["ingress"],
                                               "egress_pcap": observed["captures"]["egress"]})
    assert table["delivery"] == "VIOLATED" and table["transmission"] == "VIOLATED"
    assert table["detection"] == "UNKNOWN" and table["requirements"] == "UNKNOWN"
    assert table["fact_separation"] == "SATISFIED" and table["policy_consistency"] == "SATISFIED"
    assert set(table) == set(rules.CRITERIA)


@pytest.mark.parametrize("sample", ["complete", "unknown"])
@pytest.mark.parametrize("event", [None, {}, [], False, {"status": "unverified"}])
@pytest.mark.parametrize("action", ["ALLOW", "BLOCK", "ALERT"])
def test_capture_table_cannot_confirm_detection(sample, event, action):
    # A caller-supplied object is not a verified event for the selected policy.
    selected = block_policy if action == "BLOCK" else policy
    required = ["ingress_pcap", "egress_pcap", "service_probe", "dut_events"]
    p = selected(detection_required=True, detection_deadline_ms=100, evidence_requirements=required)
    p["expected_action"] = action
    pair = make_sample(sample)
    result = analyze(pair.ingress, pair.egress, p)
    captures = result["captures"]
    observations = {"ingress_pcap": dict(captures["ingress"]),
                    "egress_pcap": dict(captures["egress"]),
                    "service_probe": {}, "dut_events": event}
    assert rules.rule_for(p) == "DETECTION_EXPECTATION_V1"
    assert result["facts"] is not None and result["outcome"] == "UNKNOWN"
    before = canonical([p, result, observations])
    table = rules.criteria(p, result["coverage"], captures, result["facts"], observations)
    assert table["detection"] == "UNKNOWN"
    assert table["requirements"] == "UNKNOWN"
    assert table["fact_separation"] == "SATISFIED"
    assert canonical([p, result, observations]) == before


@pytest.mark.parametrize("placeholder", [{}, {"observed_at": "unverified"}])
def test_capture_table_does_not_assess_required_service(placeholder):
    pair = make_sample("complete")
    p = policy()
    result = analyze(pair.ingress, pair.egress, p)
    captures = result["captures"]
    observations = {"ingress_pcap": captures["ingress"], "egress_pcap": captures["egress"],
                    "service_probe": placeholder}
    table = rules.criteria(p, result["coverage"], captures, result["facts"], observations)
    assert table["delivery"] == table["transmission"] == "SATISFIED"
    assert table["fact_separation"] == "SATISFIED"
    assert table["requirements"] == "UNKNOWN"


@pytest.mark.parametrize("side", ["ingress", "egress"])
@pytest.mark.parametrize("fault", ["missing", "empty", "swapped", "wrong_type", "parse_error"])
def test_fact_separation_requires_both_matching_observations(side, fault):
    pair = make_sample("complete")
    p = policy()
    result = analyze(pair.ingress, pair.egress, p)
    captures = result["captures"]
    observations = {name + "_pcap": dict(value) for name, value in captures.items()}
    key = side + "_pcap"
    if fault == "missing":
        del observations[key]
    elif fault == "empty":
        observations[key] = {}
    elif fault == "swapped":
        observations[key] = captures["egress" if side == "ingress" else "ingress"]
    elif fault == "wrong_type":
        # A numeric alias of True is not a boolean capture observation.
        observations[key]["timestamps_ordered"] = 1
    else:
        raw = {"ingress": pair.ingress, "egress": pair.egress}
        raw[side] = raw[side][:-1]
        result = analyze(raw["ingress"], raw["egress"], p)
        captures = result["captures"]
        assert result["facts"] is None
        observations[key] = captures[side]
    table = rules.criteria(p, result["coverage"], captures, result["facts"], observations)
    assert table["fact_separation"] == "UNKNOWN"
    assert table["delivery"] == result["outcome"]


def test_defense_gate_never_mints_a_verdict():
    pair = make_sample("complete")
    result = analyze(pair.ingress, pair.egress, policy())
    observations = {"ingress_pcap": result["captures"]["ingress"],
                    "egress_pcap": result["captures"]["egress"]}
    gate = rules.defense_gate(policy(), observations)
    assert gate["admissible"] is False and gate["missing"] == ["service_probe"]
    assert gate["verdict"] is None
    # Claiming a class without an observation record does not make it present.
    assert rules.defense_gate(policy(evidence_requirements=["ingress_pcap", "egress_pcap",
                                                            "dut_events"]),
                              observations)["missing"] == ["dut_events"]
    complete = dict(observations, service_probe={"observed_at": "recorded"})
    admitted = rules.defense_gate(policy(), complete)
    assert admitted["admissible"] is True and admitted["missing"] == []
    assert admitted["verdict"] is None and admitted["verdict_authority"] == (
        "OPERATOR_APPROVAL_REQUIRED")
    with pytest.raises(DraftError) as caught:
        rules.defense_gate(policy(), ["ingress_pcap"])
    assert caught.value.code == "EVIDENCE_GATE_INPUT_INVALID"
