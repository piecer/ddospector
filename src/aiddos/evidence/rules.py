"""Closed criterion registry: rule selection, per-criterion table, verdict gate.

Nothing here can mint a defense verdict. A rule is only evaluated when the policy
declares it and the capture record set itself can carry the criterion; a criterion
whose evidence class is absent stays UNKNOWN and is reported as unassessed.
"""

from aiddos.runs.contracts import require

CRITERION_OUTCOMES = {"SATISFIED", "VIOLATED", "UNKNOWN"}
ISSUES = {"UNSUPPORTED_SCENARIO", "CAPTURE_COVERAGE_UNKNOWN", "NO_INGRESS_RECORDS"}
CRITERIA = ("policy_consistency", "delivery", "detection", "transmission",
            "requirements", "fact_separation")
REQUIREMENTS = {"ingress_pcap", "egress_pcap", "dut_events", "service_probe", "resource_metrics"}
SCOPE = "CAPTURE_RECORDSET_ONLY"
RULE_ORDER = ("TCP_ALLOW_CAPTURE_V1", "TCP_BLOCK_EXPECTATION_V1", "DETECTION_EXPECTATION_V1")


def _allow(policy):
    return (policy["profile_id"] == "tcpreplay-policy" and policy["ip_version"] == 4
            and policy["protocol"] == "TCP" and policy["expected_action"] == "ALLOW"
            and policy["delivery_expectation"] == "ALLOW" and not policy["detection_required"])


def _block(policy):
    # Zero delivery is observable from the record set alone, but only when the policy
    # actually states zero delivery and declares no DUT-dependent criterion.
    return (policy["profile_id"] == "tcpreplay-policy" and policy["ip_version"] == 4
            and policy["protocol"] == "TCP" and policy["expected_action"] == "BLOCK"
            and policy["delivery_expectation"] == "BLOCK" and not policy["detection_required"]
            and policy["minimum_delivery_pct"] == 0 and policy["maximum_delivery_pct"] == 0
            and "dut_events" not in policy["evidence_requirements"])


def _detection(policy):
    # Declared, but the DUT event record is outside the capture record set.
    return policy["detection_required"] and "dut_events" in policy["evidence_requirements"]


APPLIES = {"TCP_ALLOW_CAPTURE_V1": _allow, "TCP_BLOCK_EXPECTATION_V1": _block,
           "DETECTION_EXPECTATION_V1": _detection}
CRITERION = {"TCP_ALLOW_CAPTURE_V1": "delivery", "TCP_BLOCK_EXPECTATION_V1": "delivery",
            "DETECTION_EXPECTATION_V1": "detection"}
NEEDS = {"TCP_ALLOW_CAPTURE_V1": {"ingress_pcap", "egress_pcap"},
         "TCP_BLOCK_EXPECTATION_V1": {"ingress_pcap", "egress_pcap"},
         "DETECTION_EXPECTATION_V1": {"ingress_pcap", "egress_pcap", "dut_events"}}
RULES = {rule_id: {"version": 1, "scope": SCOPE, "criterion": CRITERION[rule_id],
                   "needs": NEEDS[rule_id]} for rule_id in RULE_ORDER}


def rule_for(policy):
    for rule_id in RULE_ORDER:
        if APPLIES[rule_id](policy):
            return rule_id
    return None


def evaluate(rule_id, policy, coverage, captures, facts):
    """Closed (issues, outcome) over the record set; issue order is contractual."""
    require(rule_id is None or rule_id in RULES, "EVIDENCE_RULE_UNKNOWN")
    issues = []
    if rule_id is None or not APPLIES[rule_id](policy):
        issues.append("UNSUPPORTED_SCENARIO")
    if coverage != "COMPLETE_SYNTHETIC":
        issues.append("CAPTURE_COVERAGE_UNKNOWN")
    if captures["ingress"]["packet_count"] == 0:
        issues.append("NO_INGRESS_RECORDS")
    outcome = "UNKNOWN"
    if not issues and facts is not None:
        n = captures["ingress"]["packet_count"]
        matched = facts["matched_packets"]
        if CRITERION[rule_id] != "delivery":
            outcome = "UNKNOWN"
        elif rule_id == "TCP_BLOCK_EXPECTATION_V1":
            outcome = "SATISFIED" if matched == 0 else "VIOLATED"
        else:
            low, high = policy["minimum_delivery_pct"], policy["maximum_delivery_pct"]
            outcome = "SATISFIED" if low * n <= 100 * matched <= high * n else "VIOLATED"
    return issues, outcome


def _matches_capture(capture, observation):
    # Analyzer side records are flat. Python's plain dict equality aliases True and 1.
    return (type(observation) is dict and capture.keys() == observation.keys()
            and all(type(observation[k]) is type(v) and observation[k] == v
                    for k, v in capture.items()))


def criteria(policy, coverage, captures, facts, observations):
    """Compare supplied observations with the paired records and facts from analyze()."""
    rule_id = rule_for(policy)
    table = {name: "UNKNOWN" for name in CRITERIA}
    if rule_id is not None:
        table["policy_consistency"] = "SATISFIED"
    if coverage == "COMPLETE_SYNTHETIC" and facts is not None:
        _, table["delivery"] = evaluate(rule_id, policy, coverage, captures, facts)
        if facts["unmatched_ingress_packets"] == 0 and facts["unmatched_egress_packets"] == 0:
            table["transmission"] = "SATISFIED"
        elif rule_id is not None:
            table["transmission"] = "VIOLATED"
    # Detection and requirements stay UNKNOWN. v1 assesses neither DUT events
    # nor the service observation required by every valid scenario.
    if facts is not None and all(
        _matches_capture(captures[side], observations.get(side + "_pcap"))
        for side in ("ingress", "egress")
    ):
        table["fact_separation"] = "SATISFIED"
    return table


def defense_gate(policy, observations):
    """What a defense verdict would require; the verdict itself is never produced here."""
    require(type(observations) is dict, "EVIDENCE_GATE_INPUT_INVALID")
    missing = sorted(name for name in policy["evidence_requirements"]
                     if observations.get(name) is None)
    return {"admissible": not missing, "missing": missing, "verdict": None,
            "verdict_authority": "OPERATOR_APPROVAL_REQUIRED"}
