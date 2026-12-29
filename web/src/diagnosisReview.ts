// A signed acknowledgement binds the recomputed diagnosis. It cannot change a finding.
import { reviewBatch, type Replay } from "./diagnosisBatch";
import { canonical } from "./pages/scenarios/json";
import {
  bytes,
  decode,
  digest,
  fields,
  hash,
  publicKey,
  requireMatch,
  signed,
  type Read,
} from "./diagnosisTrust";

function timestamp(value: unknown) {
  requireMatch(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= 4294967295999,
    "REVIEW_TIME",
  );
  return value;
}

// All reviews attest to the entire queue, including cases still awaiting review.
function latestObservation(report: Awaited<ReturnType<Replay>>) {
  const { ledger, windows } = report.provenance;
  const ends = windows.map((window) => {
    const spans = Object.values(window.sources).map((source) => source.coverage?.[1] ?? window.end);
    return Math.max(window.end, ...spans) + (window.clock_error_ms ?? 0);
  });
  const ledgerEnd = Math.max(ledger.coverage?.[1] ?? 0, report.change.applied_at_ms);
  return Math.max(...ends, ledgerEnd + (ledger.clock_error_ms ?? 0));
}

export async function checkReview(
  input: Read,
  batchPin: string,
  pin: string,
  dataset: "OBSERVATION" | "SYNTHETIC",
  replay: Replay,
  onInputs?: (digests: ReadonlySet<string>) => void,
) {
  // Reserve the actual bytes consumed, including proofs and signatures, without reopening files.
  const reserved = new Set<string>();
  const read: Read = (name, limit, optional) => {
    const data = input(name, limit, optional);
    if (data) reserved.add(digest(data));
    return data;
  };
  const raw = bytes(read, "signoff.json", 2048);
  requireMatch(hash(pin) === digest(raw), "SIGNOFF_PIN");
  const trust = fields(decode(raw), [
    "kind",
    "dataset",
    "reviewer_spki",
    "as_of_ms",
    "decisions_sha256",
  ]);
  requireMatch(trust.kind === "offline_review_signoff_v1");
  requireMatch(trust.dataset === dataset, "DATASET");
  const asOf = timestamp(trust.as_of_ms);
  const reviewer = publicKey(trust.reviewer_spki);
  const decisionPin = hash(trust.decisions_sha256);
  const record = fields(signed(read, "decisions", reviewer, decisionPin), [
    "kind",
    "dataset",
    "queue_sha256",
    "entries",
  ]);
  requireMatch(
    record.kind === "offline_review_decisions_v1" && record.dataset === dataset,
    "DATASET",
  );
  const queuePin = hash(record.queue_sha256);
  const items = record.entries;
  requireMatch(Array.isArray(items) && items.length <= 16, "REVIEW_SIZE");

  // Keep the same cross-case identity set and reject either original signer as reviewer.
  reserved.add(queuePin);
  let latest = 0;
  const { report: queue, exit } = await reviewBatch(
    read,
    batchPin,
    dataset,
    async (number, trustPin, group, source) => {
      const report = await replay(number, trustPin, { ...group, assessor: reviewer }, source);
      latest = Math.max(latest, latestObservation(report));
      return report;
    },
  );
  requireMatch(digest(new TextEncoder().encode(canonical(queue) + "\n")) === queuePin, "QUEUE_PIN");
  requireMatch(asOf > latest, "REVIEW_TIME");
  for (const item of queue.cases) reserved.add(item.report_sha256);
  // A history comparison also excludes the other snapshot's files as review notes.
  if (onInputs) onInputs(new Set(reserved));
  const reviewed = new Set<number>();
  const raised = new Set<number>();
  const entries = items.map((raw) => {
    const entry = fields(raw, [
      "number",
      "report_sha256",
      "action",
      "reference_sha256",
      "reviewed_at_ms",
    ]);
    const item = queue.cases.find((candidate) => candidate.number === entry.number);
    requireMatch(item && entry.report_sha256 === item.report_sha256, "REVIEW_CASE");
    requireMatch(!reviewed.has(item.number), "DUPLICATE_CASE");
    reviewed.add(item.number);
    if (entry.action === "ESCALATE") raised.add(item.number);
    else requireMatch(entry.action === item.next_action, "REVIEW_ACTION");
    const reference = hash(entry.reference_sha256);
    requireMatch(!reserved.has(reference), "REVIEW_REFERENCE");
    reserved.add(reference);
    const reviewedAt = timestamp(entry.reviewed_at_ms);
    requireMatch(reviewedAt > latest && reviewedAt <= asOf, "REVIEW_TIME");
    return entry;
  });
  const pending = queue.review_order.filter((number) => !reviewed.has(number));
  const escalated = queue.review_order.filter((number) => raised.has(number));
  const complete = pending.length === 0;
  return {
    report: {
      kind: "offline_review_record_v1",
      reviewer_sha256: digest(reviewer.export({ format: "der", type: "spki" })),
      signoff_sha256: pin,
      decisions_sha256: decisionPin,
      queue_sha256: queuePin,
      as_of_ms: asOf,
      reviewed: entries.length,
      pending,
      escalated,
      complete,
      entries,
      queue,
      defense_verdict: null,
    },
    exit: exit === 1 || escalated.length ? 1 : complete ? exit : 3,
  };
}
