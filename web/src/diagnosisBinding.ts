// Offline comparison only. The two registers must be authorized outside the observed exports.
import { canonical } from "./pages/scenarios/json";
import type { reviewBatch } from "./diagnosisBatch";
import {
  bytes,
  decode,
  digest,
  fields,
  hash,
  publicKey,
  requireMatch,
  signed,
  interval,
  roles,
  uint,
  type BindingFacts,
  type Read,
} from "./diagnosisTrust";

type Queue = Awaited<ReturnType<typeof reviewBatch>>;

function records(value: unknown, kind: string, dataset: string, batch: string) {
  const doc = fields(value, ["kind", "dataset", "batch_sha256", "cases"]);
  requireMatch(
    doc.kind === kind && doc.dataset === dataset && doc.batch_sha256 === batch,
    "REGISTER_SCOPE",
  );
  requireMatch(
    Array.isArray(doc.cases) && doc.cases.length > 0 && doc.cases.length <= 16,
    "REGISTER_SIZE",
  );
  const rows = new Map<string, unknown>();
  for (const item of doc.cases) {
    const row = fields(item, ["trust_sha256", "record"]);
    const id = hash(row.trust_sha256);
    requireMatch(!rows.has(id), "REGISTER_CASE");
    rows.set(id, row.record);
  }
  return rows;
}

type Status = "MATCH" | "MISMATCH" | "UNCONFIRMED";
const statusFor = (conflict: boolean, missing: boolean): Status =>
  conflict ? "MISMATCH" : missing ? "UNCONFIRMED" : "MATCH";

function compare(facts: BindingFacts, assetRecord: unknown, changeRecord: unknown) {
  const mismatches: string[] = [],
    unknown: string[] = [];
  function same(actual: unknown, expected: unknown, code: string) {
    if (hash(actual) !== expected) mismatches.push(code);
  }
  // The register guarantees a closed UTC interval. Every signed window must fit,
  // even when an interior clock has a larger error than either outer clock.
  function coverage(value: unknown, reason: string) {
    const span = value === null ? null : interval(value);
    if (
      !span ||
      facts.windows.some(
        ({ start, end, clock_error_ms: e }) =>
          e === null || start - e < span[0] || end + e > span[1],
      )
    )
      unknown.push(reason);
    return span;
  }
  if (assetRecord === null) unknown.push("ASSET_RECORD");
  else {
    const asset = fields(assetRecord, [
      "device_sha256",
      "path_sha256",
      "clock_source_sha256",
      "points",
      "coverage",
      "runs",
    ]);
    same(asset.device_sha256, facts.device, "ASSET_DEVICE");
    same(asset.path_sha256, facts.path, "ASSET_PATH");
    same(asset.clock_source_sha256, facts.clock, "ASSET_CLOCK");
    coverage(asset.coverage, "ASSET_COVERAGE");
    const points = fields(asset.points, roles);
    for (const role of roles) same(points[role], facts.points[role], `POINT:${role}`);
    const runs = asset.runs;
    requireMatch(Array.isArray(runs) && runs.length === facts.windows.length, "REGISTER_RUNS");
    for (const [i, window] of facts.windows.entries()) {
      const run = fields(runs[i], [
        "phase",
        "run_sha256",
        "snapshot_sha256",
        "evidence_sha256",
        "config_sha256",
        "window",
      ]);
      const phase = window.phase;
      requireMatch(run.phase === phase, "REGISTER_RUNS");
      same(run.run_sha256, facts.runs[i].run_sha256, `${phase}:RUN`);
      same(run.snapshot_sha256, facts.runs[i].snapshot_sha256, `${phase}:SNAPSHOT`);
      same(run.evidence_sha256, facts.runs[i].evidence_sha256, `${phase}:EVIDENCE`);
      same(run.config_sha256, i === 0 ? facts.previous : facts.applied, `${phase}:CONFIG`);
      const [start, end] = interval(run.window);
      if (window.start !== start || window.end !== end) mismatches.push(`${phase}:WINDOW`);
    }
  }
  if (changeRecord === null) unknown.push("CHANGE_RECORD");
  else {
    const change = fields(changeRecord, [
      "device_sha256",
      "path_sha256",
      "change_sha256",
      "applied_at_ms",
      "previous_config_sha256",
      "applied_config_sha256",
      "coverage",
      "transitions",
    ]);
    same(change.device_sha256, facts.device, "CHANGE_DEVICE");
    same(change.path_sha256, facts.path, "CHANGE_PATH");
    same(change.change_sha256, facts.change.record_sha256, "CHANGE_RECORD");
    if (uint(change.applied_at_ms) !== facts.change.applied_at_ms) mismatches.push("CHANGE_TIME");
    same(change.previous_config_sha256, facts.previous, "PREVIOUS_CONFIG");
    same(change.applied_config_sha256, facts.applied, "APPLIED_CONFIG");
    const span = coverage(change.coverage, "CHANGE_COVERAGE");
    const n = change.transitions === null ? null : uint(change.transitions);
    const ledger = facts.history;
    const sameSpan =
      span && ledger.coverage && ledger.coverage[0] === span[0] && ledger.coverage[1] === span[1];
    if (n === null || ledger.transitions === null) unknown.push("CHANGE_COUNT");
    else if (n !== ledger.transitions && sameSpan) mismatches.push("CHANGE_COUNT");
    else if (n !== 1 || ledger.transitions !== 1) unknown.push("CHANGE_COUNT");
  }
  return { status: statusFor(mismatches.length > 0, unknown.length > 0), mismatches, unknown };
}

export function openBinding(
  read: Read,
  batch: string,
  pin: string,
  dataset: string,
  assessor?: ReturnType<typeof publicKey>,
) {
  const raw = bytes(read, "binding.json", 2048);
  requireMatch(hash(pin) === digest(raw), "BINDING_PIN");
  const spec = fields(decode(raw), [
    "kind",
    "dataset",
    "batch_sha256",
    "asset_spki",
    "change_spki",
    "assets_sha256",
    "changes_sha256",
  ]);
  requireMatch(
    spec.kind === "offline_binding_v1" &&
      spec.dataset === dataset &&
      spec.batch_sha256 === hash(batch),
    "REGISTER_SCOPE",
  );
  const a = publicKey(spec.asset_spki),
    b = publicKey(spec.change_spki);
  requireMatch(!a.equals(b), "REGISTER_SIGNER");
  if (assessor) requireMatch(!a.equals(assessor) && !b.equals(assessor), "ASSESSOR");
  const assets = records(
    signed(read, "assets", a, spec.assets_sha256),
    "asset_register_v1",
    dataset,
    batch,
  );
  const changes = records(
    signed(read, "changes", b, spec.changes_sha256),
    "change_register_v1",
    dataset,
    batch,
  );
  const cases: (ReturnType<typeof compare> & { number: number })[] = [];
  function check(facts: BindingFacts) {
    const id = facts.pin;
    for (const key of [a, b])
      requireMatch(!key.equals(facts.collector) && !key.equals(facts.historian), "REGISTER_SIGNER");
    requireMatch(assets.has(id) && changes.has(id), "REGISTER_CASE");
    cases.push({ number: cases.length + 1, ...compare(facts, assets.get(id), changes.get(id)) });
    assets.delete(id);
    changes.delete(id);
  }
  function finish({ report: queue, exit }: Queue) {
    requireMatch(
      !assets.size && !changes.size && cases.length === queue.cases.length,
      "REGISTER_CASE",
    );
    // Bind the artifact to the complete original queue, without exporting references or granting recovery.
    for (const [i, row] of cases.entries()) {
      if (queue.cases[i].status === "INCONCLUSIVE") {
        row.unknown.push("OBSERVATION_HELD");
        row.status = statusFor(row.mismatches.length > 0, true);
      }
    }
    const count = (status: Status) => cases.filter((row) => row.status === status).length;
    const mismatch = count("MISMATCH");
    const incomplete = queue.incomplete || cases.some((row) => row.unknown.length > 0);
    const status = statusFor(mismatch > 0, count("UNCONFIRMED") > 0);
    return {
      report: {
        kind: "offline_binding_check_v1",
        scope: dataset === "SYNTHETIC" ? "SYNTHETIC_REGRESSION_ONLY" : "PINNED_RECORDS_ONLY",
        dataset,
        batch_sha256: batch,
        binding_sha256: pin,
        queue_sha256: digest(new TextEncoder().encode(canonical(queue) + "\n")),
        queue_status: queue.status,
        status,
        incomplete,
        defense_verdict: null,
        counts: {
          total: cases.length,
          matched: count("MATCH"),
          mismatch,
          unconfirmed: count("UNCONFIRMED"),
        },
        cases,
      },
      exit: mismatch || exit === 1 ? 1 : incomplete ? 3 : exit,
    };
  }
  return { check, finish };
}
