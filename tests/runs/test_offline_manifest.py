"""Validated synthetic manifest variants; no DB, worker, asset reads or traffic.

Only the initial snapshot comes from captured HTTP bytes. Repeated pure calls
are not real worker retry attempts or a fresh producer-parity corpus.
"""

import hashlib
import json
from copy import deepcopy
from itertools import permutations, product
from pathlib import Path

import pytest
from manifest_cases import SHARDS, categories, expected_bytes, supervised_batch

from aiddos.api.catalog import PROFILES_V1
from aiddos.runs import offline

ROOT = Path(__file__).resolve().parents[2]


def encode(value):
    # Independent test encoder implements the published canonical JSON contract.
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def digest(value):
    return hashlib.sha256(encode({k: v for k, v in value.items() if k != "digest"})).hexdigest()


def variants():
    for label, *values in categories():
        yield pytest.param(*values, id=label)


def test_manifest_categories_match_the_contract():
    # Enumerate by exclusion, independent of the generator and its constants.
    roles = ("ingress_pcap", "egress_pcap", "dut_events", "service_probe", "resource_metrics")
    expected = {}
    for protocol, declared, action, delivery, detect in product(
        ("TCP", "UDP", "DNS", "HTTP"),
        (False, True),
        ("ALLOW", "BLOCK", "ALERT"),
        ("ALLOW", "BLOCK"),
        (False, True),
    ):
        replay = protocol != "HTTP"
        if not replay and declared:
            continue
        if (action == "ALERT" and not detect) or (action != "ALERT" and action != delivery):
            continue
        profile = "tcpreplay-policy" if replay else "k6-http"
        status = "DECLARED_UNVERIFIED" if declared else "NOT_DECLARED"
        if not replay:
            status = "NOT_APPLICABLE"
        for flags in product((False, True), repeat=3):
            bits = "".join("1" if active else "0" for active in flags)
            for present in product((False, True), repeat=len(roles)):
                ingress, egress, events, service, metrics = present
                if not service or (replay and not (ingress and egress)):
                    continue
                if (detect and not events) or (any(flags) and not metrics):
                    continue
                evidence = tuple(role for role, yes in zip(roles, present, strict=True) if yes)
                prefix = f"{protocol}-{status}-{action}-{delivery}-{detect}-{bits}"
                expected[f"{prefix}-{'+'.join(evidence)}"] = (
                    (profile, protocol, declared, status),
                    (action, delivery, detect),
                    flags,
                    evidence,
                )
    actual = list(variants())
    assert len(actual) == len(expected) == 720
    assert {case.id: case.values for case in actual} == expected


def test_supervised_batches_preserve_every_category_and_numeric_variant():
    # The original 30 columns assigned a specific numeric seed to each category.
    # Splitting a column must not reset the sample values in its second half.
    assert SHARDS == 60
    original = [(label, index // 30 + 1) for index, (label, *_) in enumerate(categories())]
    observed = []
    for shard in range(SHARDS):
        batch = supervised_batch(shard)
        assert len(batch) == 12
        observed.extend((variant[0], seed) for seed, variant in batch)
    assert len(observed) == 720 and sorted(observed) == sorted(original)


@pytest.fixture(scope="module")
def captured_snapshot():
    corpus = ROOT / "tests/fixtures/runs/h1"
    index = json.loads((corpus / "selected-index.json").read_text())
    entry = next(item for item in index if item["state"] == "QUEUED")
    body = (corpus / entry["body"]).read_bytes()
    assert hashlib.sha256(body).hexdigest() == entry["sha256"]
    return json.loads(body)["snapshot"]


@pytest.mark.parametrize("traffic,policy,resources,evidence", tuple(variants()))
def test_valid_manifest_variants_have_exact_repeatable_bytes(
    captured_snapshot, traffic, policy, resources, evidence
):
    profile, protocol, declared, asset_status = traffic
    action, delivery, detection = policy
    snapshot = deepcopy(captured_snapshot)
    scenario = snapshot["scenario"]
    definition = scenario["definition"]
    # Keep rates, counts and duration distinguishable even for the original fixture.
    definition["traffic_budget"].update(max_pps=13, duration_seconds=7)
    definition.update(
        profile_id=profile,
        protocol=protocol,
        expected_action=action,
        delivery_expectation=delivery,
        detection_required=detection,
        pcap_asset={"label": "declared only", "sha256": "a" * 64, "size_bytes": 64}
        if declared
        else None,
    )
    criteria = {
        "minimum_delivery_pct": 90 if delivery == "ALLOW" else 0,
        "maximum_delivery_pct": 100 if delivery == "ALLOW" else 5,
        "detection_deadline_ms": 60000 if detection else None,
    }
    definition["success_criteria"] = deepcopy(criteria)
    for field, enabled, limit in zip(
        ("max_cpu_pct", "max_memory_pct", "max_sessions"),
        resources,
        (75, 80, 1000),
        strict=True,
    ):
        definition["stop_conditions"][field] = limit if enabled else None
    scenario["profile_snapshot"] = deepcopy(next(p for p in PROFILES_V1 if p["id"] == profile))
    # Membership alone cannot detect sorting the caller's ordered evidence list.
    for order in permutations(evidence):
        definition["evidence_requirements"] = list(order)
        scenario["digest"] = digest(scenario)
        snapshot["digest"] = digest(snapshot)
        source_bytes = encode(snapshot)
        expected = expected_bytes(snapshot["digest"], definition, policy, order, asset_status)
        verified = offline.verify(source_bytes)
        first = offline.compile_manifest(verified)
        assert first == expected and len(first) <= 8192
        assert encode(verified) == source_bytes  # Compilation must not mutate its input.
        assert offline.compile_manifest(offline.verify(source_bytes)) == first
