"""Independent categorical inputs and canonical Result oracle shared by A14 tests."""

from copy import deepcopy
from itertools import combinations, product

from tests.api.scenario_producer import canonical, digest

# Halve each original column to fit the same 60-second child budget under load.
COLUMNS = 30
PAIRS_PER_BATCH = 12
SHARDS = 2 * COLUMNS
ROLES = ("ingress_pcap", "egress_pcap", "dut_events", "service_probe", "resource_metrics")
POLICIES = (
    ("ALLOW", "ALLOW", False),
    ("ALLOW", "ALLOW", True),
    ("BLOCK", "BLOCK", False),
    ("BLOCK", "BLOCK", True),
    ("ALERT", "ALLOW", True),
    ("ALERT", "BLOCK", True),
)
TRAFFIC = tuple(
    ("tcpreplay-policy", protocol, declared, status)
    for protocol in ("TCP", "UDP", "DNS")
    for declared, status in ((False, "NOT_DECLARED"), (True, "DECLARED_UNVERIFIED"))
) + (("k6-http", "HTTP", False, "NOT_APPLICABLE"),)


def categories():
    for traffic, policy, resources in product(TRAFFIC, POLICIES, product((False, True), repeat=3)):
        required = {"service_probe"}
        if traffic[0] == "tcpreplay-policy":
            required.update(("ingress_pcap", "egress_pcap"))
        if policy[2]:
            required.add("dut_events")
        if any(resources):
            required.add("resource_metrics")
        optional = tuple(role for role in ROLES if role not in required)
        for size in range(len(optional) + 1):
            for extra in combinations(optional, size):
                evidence = tuple(role for role in ROLES if role in required or role in extra)
                label = "-".join(
                    (
                        traffic[1],
                        traffic[3],
                        policy[0],
                        policy[1],
                        str(policy[2]),
                        "".join(str(int(flag)) for flag in resources),
                        "+".join(evidence),
                    )
                )
                yield label, traffic, policy, resources, evidence


def supervised_batch(shard):
    """Keep the original numeric variation independent of the local DB revision."""
    column, half = divmod(shard, 2)
    variants = list(categories())[column::COLUMNS]
    offset = half * PAIRS_PER_BATCH
    return list(enumerate(variants[offset : offset + PAIRS_PER_BATCH], start=offset + 1))


def expected_bytes(snapshot_digest, definition, policy, evidence, asset_status):
    action, delivery, detection = policy
    expected = {
        "schema_version": 1,
        "kind": "offline_preparation",
        "snapshot_digest": snapshot_digest,
        "checks": ["SNAPSHOT_INTEGRITY", "POLICY_CONSISTENCY", "REQUIREMENTS_COMPILED"],
        "expected_policy": {
            "expected_action": action,
            "delivery_expectation": delivery,
            "detection_required": detection,
        },
        "success_criteria": deepcopy(definition["success_criteria"]),
        "declared_limits": {
            "traffic_budget": deepcopy(definition["traffic_budget"]),
            "stop_conditions": deepcopy(definition["stop_conditions"]),
        },
        "evidence_requirements": [
            {"role": role, "availability": "NOT_INGESTED"} for role in evidence
        ],
        "asset_status": asset_status,
        "evaluation": "NOT_EVALUATED",
        "defense_verdict": None,
        "measurements": None,
    }
    expected["digest"] = digest(expected)
    return canonical(expected)
