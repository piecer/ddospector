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
    assert [pair["category"] for pair in pairs] == labels[shard::SHARDS]
    assert len(pairs) == 24 and len({p["snapshot_digest"] for p in pairs}) == len(pairs)
    for field in ("run_id", "request_id", "worker_instance"):
        ids = [run[field] for pair in pairs for run in pair["runs"]]
        assert len(ids) == len(set(ids)) == 48
        assert all(UUID(item).version == 4 and str(UUID(item)) == item for item in ids)
    for pair in pairs:
        first, second = pair["runs"]
        assert pair["modeled_attempt_hashes"] == [first["sha256"]] * 3
        assert first["attempt"] == second["attempt"] == 1
        assert first["sha256"] == second["sha256"]
        assert first["started_at"] < second["started_at"]
        assert 0 < first["bytes"] == second["bytes"] <= 8192
    assert result["quota"] == [48, 0, 0, 48 * 65536]
    assert result["rerun_exit"] == 69
    assert result["api"] == json.loads((output / "api-started.json").read_bytes())["identity"]
