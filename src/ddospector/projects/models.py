"""Only summaries from project.ts; no raw inputs, inferred verdict or arbitrary JSON."""

import hashlib
from datetime import datetime
from typing import Annotated, Literal

from pydantic import Field, ValidationError

from aiddos.api.errors import DraftError
from aiddos.api.models import ClosedModel
from aiddos.api.scenarios import canonical
from aiddos.evidence.samples import SAMPLE_IDS, make_sample
from aiddos.runs.contracts import identifier, raw_json, require

Name = Annotated[str, Field(pattern=r"^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]{0,47}$")]
Hash = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Pct = Annotated[int, Field(ge=0, le=100)]
Count = Annotated[int, Field(ge=0, le=10000)]
Duration = Annotated[int, Field(ge=0, le=3600000)]


def sha(data):
    return hashlib.sha256(data).hexdigest()


SAMPLES = {(sha(pair.ingress), sha(pair.egress)): pair.sample_id
           for pair in map(make_sample, SAMPLE_IDS)}
# SHA-256 of canonical project.ts example observations except end_ms (checked separately).
# Only the violation sample has a row after ingress end: +11 ms includes that row.
EXAMPLES = {
    "complete": "9067679b09f56e92f029615f7f68edd4d9bb7ff32557d9dd6bb553fdce2f5d90",
    "unknown": "09ef1074b9ae9f26f8995bc0699c9c0c8c42609eb1d99653d9704e7241149292",
    "violation": "b9b94f3adab1a7e0f216c70efb3f74ba10ccc8ae59eca6f0a79372d59f0e6172",
    "violation-late": "10c70c4e7499ebab05fe97b99a08703179fbd133e3950c6f248bce0a762cf3b3",
}


class Limits(ClosedModel):
    tail_ms: int = Field(ge=0, le=60000)
    detection_ms: Duration
    latency_ms: Duration
    availability_pct: Pct
    cpu_pct: Pct
    memory_pct: Pct


class Delivery(ClosedModel):
    minimum: Pct
    maximum: Pct


class Link(ClosedModel):
    id: str
    version: int = Field(ge=1, le=10)
    digest: Hash


class Criteria(ClosedModel):
    name: Name
    version: int = Field(ge=1, le=32)
    range: Delivery
    limits: Limits | None
    server: Link | None = None


class Capture(ClosedModel):
    sha256: Hash
    records: int = Field(ge=0, le=65536)
    comparable: int = Field(ge=0, le=65536)


class Channel(ClosedModel):
    sha256: Hash | None
    included: Count
    excluded: Count


class Observations(ClosedModel):
    provenance: Literal["SYNTHETIC", "UNVERIFIED"]
    start_ms: int = Field(ge=0, le=4294967295999)
    end_ms: int
    events: Channel
    service: Channel
    resources: Channel
    detections: Count
    first_detection_ms: int | None
    successes: Count
    p95_ms: Duration | None
    peak_cpu_bp: Count | None
    mean_cpu_bp: Count | None
    peak_memory_bp: Count | None
    mean_memory_bp: Count | None

    def check(self, tail, sample):
        require(self.start_ms <= self.end_ms - tail <= 4294967295999)
        if sample:
            require(self.start_ms == 1700000000000 and self.end_ms == 1700000000009 + tail)
        if self.provenance == "SYNTHETIC":
            key = "violation-late" if sample == "violation" and tail >= 11 else sample
            require(sha(canonical(self.model_dump(exclude={"end_ms"}))) == EXAMPLES.get(key))
        sources = (self.events, self.service, self.resources)
        require(any(c.sha256 for c in sources))
        for channel in sources:
            require(channel.included + channel.excluded <= (10000 if channel.sha256 else 0))
        slots = self.end_ms - self.start_ms + 1
        require(0 <= self.events.included - self.detections <= slots)
        first = self.first_detection_ms
        if self.detections:
            require(first is not None and 0 <= first <= slots - self.detections)
        else:
            require(first is None)
        require(self.successes <= self.service.included <= slots)
        require((self.p95_ms is not None) == bool(self.successes))
        count = self.resources.included
        require(count <= slots)
        for peak, mean in ((self.peak_cpu_bp, self.mean_cpu_bp),
                           (self.peak_memory_bp, self.mean_memory_bp)):
            if count:
                require(peak is not None and mean is not None and peak // count <= mean <= peak)
            else:
                require(peak is None and mean is None)


class Reading(ClosedModel):
    scenario: int = Field(ge=0, le=31)
    compared_at: str = Field(
        pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$"
    )
    ingress: Capture
    egress: Capture
    matched: int = Field(ge=0, le=65536)
    observations: Observations | None

    def check(self, limits):
        datetime.fromisoformat(self.compared_at)
        a, b = self.ingress, self.egress
        require(self.matched <= a.comparable <= a.records)
        require(self.matched <= b.comparable <= b.records)
        if a.sha256 == b.sha256:
            require(a == b and self.matched == a.comparable)
        sample = SAMPLES.get((a.sha256, b.sha256))
        if sample:
            require(a.records == a.comparable == 10)
            expected = 10 if sample == "complete" else 9
            require(b.records == b.comparable == self.matched == expected)
        if limits is None:
            require(self.observations is None)
        else:
            require(self.observations is not None and a.comparable > 0)
            self.observations.check(limits.tail_ms, sample)


class Project(ClosedModel):
    name: Name
    scenarios: list[Criteria] = Field(max_length=32)
    selected: int | None = Field(default=None, ge=0, le=31)
    records: list[Reading] = Field(max_length=100)

    def check(self):
        require(self.name == self.name.strip())
        if "selected" in self.model_fields_set:
            require(self.selected is not None and self.selected < len(self.scenarios))
        versions = {}
        for item in self.scenarios:
            require(item.name == item.name.strip())
            require(item.version == versions.get(item.name, 0) + 1)
            versions[item.name] = item.version
            require(item.range.minimum <= item.range.maximum)
            if "server" in item.model_fields_set:
                require(item.server is not None)
                identifier(item.server.id)
        for record in self.records:
            require(record.scenario < len(self.scenarios))
            record.check(self.scenarios[record.scenario].limits)


class Save(ClosedModel):
    revision: int = Field(ge=0, le=2147483647)
    project: Project


def parse(raw):
    try:
        value = Save.model_validate(raw_json(raw))
        value.project.check()
        return value
    except (ValidationError, ValueError):
        raise DraftError("VALIDATION_ERROR") from None
