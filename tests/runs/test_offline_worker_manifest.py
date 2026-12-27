"""A14: distinct supervised first attempts, not automatic retries of one Run."""

import json
from uuid import UUID

import pytest
from manifest_cases import SHARDS, categories
from offline_fixtures import application_probe

pytestmark = pytest.mark.requires_docker


@pytest.mark.parametrize("shard", range(SHARDS))
def test_same_capture_has_identical_published_bytes(owned_pg, record_property, shard):
    labels = [label for label, *_ in categories()]
    assert len(labels) == len(set(labels)) == 720
    case = f"manifest-{shard:02d}"
    output = owned_pg.directory / ("application-" + case)
    record_property("manifest_directory", str(output))
    result = application_probe(owned_pg, case)
    assert result["case"] == case and result["unowned_denied"]
    pairs = result["manifests"]
    # Check the partition independently of the child. Each original column is
    # split into two consecutive halves; no pair is divided between databases.
    column, half = divmod(shard, 2)
    expected = labels[column::30][half * 12 : half * 12 + 12]
    assert [pair["category"] for pair in pairs] == expected
    assert len(pairs) == 12 and len({p["snapshot_digest"] for p in pairs}) == len(pairs)
    count = 2 * len(pairs)
    for field in ("run_id", "request_id", "worker_instance"):
        ids = [run[field] for pair in pairs for run in pair["runs"]]
        assert len(ids) == len(set(ids)) == count
        assert all(UUID(item).version == 4 and str(UUID(item)) == item for item in ids)
    # Verify both published snapshots with the original numeric variation, not
    # just a matching label or two outputs from the same incorrectly reset seed.
    for revision, pair in enumerate(pairs, start=1):
        first, second = pair["runs"]
        sample = 12 * half + revision
        assert (first["ordinal"], second["ordinal"]) == (2 * revision, 2 * revision - 1)
        for run in (first, second):
            captured = json.loads((output / f"worker-{run['ordinal']:02d}.snapshot").read_bytes())
            assert captured["source_revision"] == revision
            assert captured["digest"] == pair["snapshot_digest"]
            spec = captured["scenario"]["definition"]
            assert spec["ip_version"] == (6 if sample % 2 else 4)
            assert spec["traffic_budget"] == {
                "max_connections": sample,
                "duration_seconds": 30 + sample,
                "max_pps": 100 + sample,
                "max_packets": 1_000 + sample,
                "max_bps": 10_000 + sample,
                "max_bytes": 100_000 + sample,
            }
            assert spec["stop_conditions"]["max_legitimate_loss_pct"] == sample % 5
            assert spec["stop_conditions"]["max_service_latency_ms"] == 200 + sample
        assert pair["modeled_attempt_hashes"] == [first["sha256"]] * 3
        assert first["attempt"] == second["attempt"] == 1
        assert first["sha256"] == second["sha256"]
        assert first["started_at"] < second["started_at"]
        assert 0 < first["bytes"] == second["bytes"] <= 8192
    assert result["quota"] == [count, 0, 0, count * 65536]
    assert result["rerun_exit"] == 69
    assert result["api"] == json.loads((output / "api-started.json").read_bytes())["identity"]
