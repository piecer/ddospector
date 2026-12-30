// Offline only. The expected digest is supplied by the reviewer, never by a signed input.
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { sampleCatalog } from "./pages/evidence/catalog";
import { canonical, parseJSON } from "./pages/scenarios/json";
import type { diagnose } from "./pages/runs/diagnosis";
import type { verifyChange } from "./pages/runs/changeRecord";

const phases = ["before", "after", "followup"] as const;
export const roles = ["ingress", "egress", "events", "service", "resources"] as const;
const samples = new Set<string>(sampleCatalog.flatMap((s) => [s.ingress.sha256, s.egress.sha256]));
const anchors = ["run_sha256", "snapshot_sha256", "evidence_sha256"] as const;
const target = ["device_sha256", "path_sha256"] as const;
export type Read = (
  file: string,
  limit: number,
  optional?: boolean,
) => Uint8Array<ArrayBuffer> | undefined;
type Fields = Record<string, unknown>;
type Report = ReturnType<typeof diagnose> & { policy_sha256: string };
type Change = Awaited<ReturnType<typeof verifyChange>>;
type Timing = Record<Exclude<(typeof roles)[number], "ingress">, number[]>;

// Only fixed diagnostic codes, never input strings, filesystem paths or key material.
export class TrustError extends Error {}
export function requireMatch(ok: unknown, code = "SCHEMA"): asserts ok {
  if (!ok) throw new TrustError(code);
}
export function fields(value: unknown, names: readonly string[]) {
  requireMatch(value !== null && typeof value === "object" && !Array.isArray(value));
  requireMatch(
    Object.keys(value).length === names.length && names.every((k) => Object.hasOwn(value, k)),
  );
  return value as Fields;
}
function triple(value: unknown): unknown[] {
  requireMatch(Array.isArray(value) && value.length === 3);
  return value;
}
export function hash(value: unknown) {
  requireMatch(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
  return value;
}
export function uint(value: unknown, max = 4294967295999) {
  requireMatch(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max,
  );
  return value;
}
export function interval(value: unknown) {
  requireMatch(Array.isArray(value) && value.length === 2);
  const first = uint(value[0]),
    last = uint(value[1]);
  requireMatch(first <= last);
  return [first, last] as const;
}
export function bytes(read: Read, name: string, max: number) {
  const raw = read(name, max);
  requireMatch(raw && raw.length > 0 && raw.length <= max);
  return raw;
}
export const digest = (raw: Uint8Array) => createHash("sha256").update(raw).digest("hex");
export const decode = (raw: Uint8Array) =>
  parseJSON(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
export function publicKey(value: unknown) {
  requireMatch(typeof value === "string" && value.length === 60, "SIGNER");
  const key = createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
  requireMatch(
    key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).toString("base64") === value,
    "SIGNER",
  );
  return key;
}
export function signed(
  read: Read,
  name: "collection" | "ledger" | "truth" | "decisions" | "assets" | "changes",
  key: KeyObject,
  expected: unknown,
) {
  const raw = bytes(
    read,
    name + ".json",
    name === "truth" || name === "assets" ? 65536 : name === "ledger" ? 4096 : 16384,
  );
  const signature = bytes(read, name + ".sig", 64);
  requireMatch(signature.length === 64 && verify(null, raw, key, signature), "SIGNATURE");
  requireMatch(digest(raw) === hash(expected), "RECEIPT_PIN");
  return decode(raw);
}

// Every bound covers both the corrected observations and the signed coverage claims.
function clockVerifier(read: Read, reference: string, limit: number, blockers: Set<string>) {
  return (
    obj: Fields,
    name: (typeof phases)[number] | "ledger",
    subject: unknown,
    start: number,
    end: number,
  ) => {
    const value = obj.clock_error_ms === null ? null : uint(obj.clock_error_ms);
    if (obj.clock_proof_sha256 !== null) {
      const proof = bytes(read, name + ".clock.json", 2048);
      requireMatch(digest(proof) === hash(obj.clock_proof_sha256), "CLOCK_DIGEST");
      const bound = fields(decode(proof), [
        "kind",
        "subject_sha256",
        "reference_sha256",
        "valid",
        "offset_ms",
        "drift_ms",
        "resolution_ms",
      ]);
      requireMatch(
        bound.kind === "clock_bound_v1" &&
          bound.subject_sha256 === subject &&
          bound.reference_sha256 === reference,
        "CLOCK_BINDING",
      );
      const minimum = uint(bound.offset_ms) + uint(bound.drift_ms) + uint(bound.resolution_ms);
      requireMatch(value === null || minimum <= value, "CLOCK_BOUND");
      const [from, to] = interval(bound.valid);
      if (value !== null && (from > start - value || to < end + value))
        blockers.add(`${name}:CLOCK_VALIDITY`);
    }
    if (value === null || !obj.clock_proof_sha256) blockers.add(`${name}:NO_CLOCK_PROOF`);
    if (value !== null && value > limit) blockers.add(`${name}:CLOCK_LIMIT`);
    return value;
  };
}

function checkWindow(
  phase: (typeof phases)[number],
  trial: Fields,
  row: Report["trials"][number],
  timing: Timing,
  points: Fields,
  deadline: number,
  clock: ReturnType<typeof clockVerifier>,
  blockers: Set<string>,
) {
  const [start, end] = interval(trial.window);
  requireMatch(row.window && start === row.window[0] && end === row.window[1], "WINDOW");
  const sources = fields(trial.sources, roles);
  const inputs = roles.map((role) => {
    const source = fields(sources[role], ["point_sha256", "sha256", "coverage", "missed"]);
    const span = source.coverage === null ? null : interval(source.coverage);
    return { role, source, span };
  });
  const error = clock(
    trial,
    phase,
    trial.run_sha256,
    Math.min(start, ...inputs.map(({ span }) => span?.[0] ?? start)),
    Math.max(end, ...inputs.map(({ span }) => span?.[1] ?? end)),
  );
  // Each corrected timestamp, including the window edge, may move independently.
  const margin = error === null ? null : 2 * error;
  for (const { role, source, span } of inputs) {
    const actual = row.evidence[role];
    requireMatch(source.point_sha256 === points[role], "COLLECTION_POINT");
    requireMatch(actual && source.sha256 === actual.sha256, "SOURCE_DIGEST");
    const tag = `${phase}:${role}`;
    if (!actual.sha256) blockers.add(`${tag}:MISSING`);
    else if (samples.has(actual.sha256)) blockers.add(`${tag}:CATALOG_SAMPLE`);
    else if (("records" in actual ? actual.records : actual.included) === 0)
      blockers.add(`${tag}:EMPTY`);
    if (source.missed === null || uint(source.missed) !== 0) blockers.add(`${tag}:LOSS`);
    if ("excluded" in actual && actual.excluded > 0) blockers.add(`${tag}:EXCLUDED`);
    if (!span) blockers.add(`${tag}:NO_COVERAGE`);
    else if (margin !== null && (span[0] > start - margin || span[1] < end + margin))
      blockers.add(`${tag}:COVERAGE`);
    if (
      role !== "ingress" &&
      margin !== null &&
      timing[role].some((offset) => offset < margin || offset + margin > end - start)
    )
      blockers.add(`${tag}:TIME_BOUNDARY`);
  }
  const delay = row.observed.values.detection;
  const range = delay === null || margin === null ? null : [delay - margin, delay + margin];
  if (range && (range[0] < 0 || (range[0] <= deadline && range[1] > deadline)))
    blockers.add(`${phase}:DETECTION_UNCERTAIN`);
  return {
    phase,
    start,
    end,
    clock_error_ms: error,
    detection_range_ms: range,
    sources: Object.fromEntries(
      inputs.map(({ role, span, source }) => [role, { coverage: span, missed: source.missed }]),
    ),
  };
}

// Ordering must be definite. Two identical, exact measurements are unambiguous.
export function ambiguousDelay(a: number[] | null, b: number[] | null) {
  if (!a || !b || a[1] < b[0] || b[1] < a[0]) return false;
  return a[0] !== a[1] || b[0] !== b[1];
}

function checkHistory(
  ledger: Fields,
  change: Change,
  windows: ReturnType<typeof checkWindow>[],
  clock: ReturnType<typeof clockVerifier>,
  blockers: Set<string>,
) {
  const [before, after, last] = windows;
  // Both adjacent changes feed the trend, including changes within the deadline.
  // Touching intervals allow equality and a different direction unless both are points.
  for (const [earlier, later] of [
    [before, after],
    [after, last],
  ]) {
    const a = earlier.detection_range_ms;
    const b = later.detection_range_ms;
    if (ambiguousDelay(a, b)) blockers.add(`${later.phase}:DETECTION_TREND`);
  }
  const coverage = ledger.coverage === null ? null : interval(ledger.coverage);
  const [ledgerStart, ledgerEnd] = coverage ?? [before.start, last.end];
  const uncertainty = clock(ledger, "ledger", change.record_sha256, ledgerStart, ledgerEnd);
  if (ledger.transitions === null || uint(ledger.transitions) !== 1) blockers.add("CHANGE_COUNT");
  if (ledger.coverage === null) blockers.add("LEDGER_COVERAGE");
  else if (
    uncertainty !== null &&
    before.clock_error_ms !== null &&
    last.clock_error_ms !== null &&
    (ledgerStart + uncertainty > before.start - before.clock_error_ms ||
      ledgerEnd - uncertainty < last.end + last.clock_error_ms)
  )
    blockers.add("LEDGER_COVERAGE");
  if (
    uncertainty !== null &&
    before.clock_error_ms !== null &&
    after.clock_error_ms !== null &&
    (before.end + before.clock_error_ms >= change.applied_at_ms - uncertainty ||
      change.applied_at_ms + uncertainty >= after.start - after.clock_error_ms)
  )
    blockers.add("CHANGE_TIME");
  if (
    after.clock_error_ms !== null &&
    last.clock_error_ms !== null &&
    after.end + after.clock_error_ms >= last.start - last.clock_error_ms
  )
    blockers.add("FOLLOWUP_TIME");
  return {
    transitions: ledger.transitions,
    coverage,
    clock_error_ms: uncertainty,
  };
}

// Authenticate both statements before opening any observation files. Each pin describes
// one historical export, not a general-purpose key ring or evidence import permission.
// Keep cross-export matching material private; the existing signed outputs stay byte-stable.
export type HistoryBasis = { anchor: string; identities: string[][] };
export type Cohort = {
  assessor: KeyObject;
  dataset: string;
  identities: Set<string>;
  onVerified?: (basis: HistoryBasis) => void;
};
// Unlabelled reviews use the same dataset and identity fences, but have no truth signer.
export type ReviewGroup = { assessor: null; dataset: string; identities: Set<string> };
// A binding check consumes verified facts in memory, never the public summary or a second read.
export type BindingFacts = {
  pin: string;
  collector: KeyObject;
  historian: KeyObject;
  device: string;
  path: string;
  clock: string;
  points: Fields;
  runs: Fields[];
  windows: ReturnType<typeof checkWindow>[];
  change: Change;
  previous: string;
  applied: string;
  history: ReturnType<typeof checkHistory>;
};
export function openTrust(
  pin: string,
  read: Read,
  cohort?: Cohort | ReviewGroup,
  onBinding?: (facts: BindingFacts) => void,
) {
  const raw = bytes(read, "trust.json", 8192);
  requireMatch(hash(pin) === digest(raw), "TRUST_PIN");
  const trust = fields(decode(raw), [
    "kind",
    "dataset",
    ...target,
    "policy_sha256",
    "points",
    "runs",
    "collector_spki",
    "ledger_spki",
    "ledger_sha256",
    "clock_source_sha256",
    "max_clock_error_ms",
  ]);
  requireMatch(trust.kind === "observation_trust_v1");
  const dataset = trust.dataset;
  requireMatch(dataset === "OBSERVATION" || dataset === "SYNTHETIC");
  const collector = publicKey(trust.collector_spki),
    historian = publicKey(trust.ledger_spki);
  requireMatch(!collector.equals(historian), "SIGNER");
  const ledger = fields(signed(read, "ledger", historian, trust.ledger_sha256), [
    "kind",
    ...target,
    "reference",
    "applied_at_ms",
    "state",
    "change_sha256",
    "collection_sha256",
    "previous_config_sha256",
    "applied_config_sha256",
    "coverage",
    "transitions",
    "clock_error_ms",
    "clock_proof_sha256",
  ]);
  const collection = fields(signed(read, "collection", collector, ledger.collection_sha256), [
    "kind",
    "dataset",
    "policy_sha256",
    "trials",
  ]);
  requireMatch(ledger.kind === "change_ledger_v1" && collection.kind === "collection_v1");
  requireMatch(collection.dataset === dataset, "DATASET");
  const points = fields(trust.points, roles);
  for (const role of roles) hash(points[role]);
  requireMatch(points.ingress !== points.egress, "DIRECTION");
  const runs = triple(trust.runs).map((r) => fields(r, anchors));
  for (const name of anchors) {
    const refs = runs.map((r) => hash(r[name]));
    if (name !== "snapshot_sha256") requireMatch(new Set(refs).size === 3, "REUSED_RUN");
  }
  if (cohort) {
    requireMatch(dataset === cohort.dataset, "DATASET");
    if (cohort.assessor !== null)
      requireMatch(
        !cohort.assessor.equals(collector) && !cohort.assessor.equals(historian),
        "ASSESSOR",
      );
    for (const run of runs) {
      for (const key of ["run_sha256", "evidence_sha256"]) {
        const id = `${key}:${hash(run[key])}`;
        requireMatch(!cohort.identities.has(id), "REUSED_RUN");
        cohort.identities.add(id);
      }
    }
  }
  const trials = triple(collection.trials);
  const checkTarget = (data: Fields) => {
    requireMatch(data.device_sha256 === hash(trust.device_sha256), "DEVICE");
    requireMatch(data.path_sha256 === hash(trust.path_sha256), "PATH");
  };
  checkTarget(ledger);
  requireMatch(
    ledger.state === "APPLIED" &&
      hash(ledger.previous_config_sha256) !== hash(ledger.applied_config_sha256),
    "CONFIG_CHANGE",
  );
  const limit = uint(trust.max_clock_error_ms);
  const reference = hash(trust.clock_source_sha256);
  return (report: Report, change: Change, timing: Timing[]) => {
    requireMatch(
      report.policy_sha256 === hash(trust.policy_sha256) &&
        collection.policy_sha256 === report.policy_sha256,
      "POLICY",
    );
    requireMatch(
      ledger.change_sha256 === change.record_sha256 &&
        ledger.reference === change.reference &&
        ledger.applied_at_ms === change.applied_at_ms,
      "CHANGE",
    );
    const blockers = new Set<string>();
    if (dataset === "SYNTHETIC") blockers.add("SYNTHETIC");
    const clock = clockVerifier(read, reference, limit, blockers);
    const deadline = report.scenarios[0]?.limits?.detection_ms;
    requireMatch(deadline !== undefined);
    const windows = phases.map((phase, i) => {
      const row = report.trials[i];
      const trial = fields(trials[i], [
        "phase",
        ...target,
        ...anchors,
        "config_sha256",
        "window",
        "clock_error_ms",
        "clock_proof_sha256",
        "sources",
      ]);
      checkTarget(trial);
      requireMatch(
        trial.phase === phase && anchors.every((k) => trial[k] === runs[i][k]),
        "RUN_BINDING",
      );
      requireMatch(
        trial.config_sha256 ===
          (i === 0 ? ledger.previous_config_sha256 : ledger.applied_config_sha256),
        "CONFIG_CHANGE",
      );
      return checkWindow(phase, trial, row, timing[i], points, deadline, clock, blockers);
    });
    const history = checkHistory(ledger, change, windows, clock, blockers);
    onBinding?.({
      pin,
      collector,
      historian,
      device: hash(trust.device_sha256),
      path: hash(trust.path_sha256),
      clock: reference,
      points,
      runs,
      windows,
      change,
      history,
      previous: hash(ledger.previous_config_sha256),
      applied: hash(ledger.applied_config_sha256),
    });
    if (cohort && cohort.assessor !== null && cohort.onVerified) {
      // The two comparisons already require identical input profiles and sample schedules
      // within their own series. Identical signed first and second trials bridge the series.
      const anchor = [
        trust.device_sha256,
        trust.path_sha256,
        points,
        trust.policy_sha256,
        trust.collector_spki,
        trust.ledger_spki,
        reference,
        limit,
        ledger.previous_config_sha256,
        ledger.applied_config_sha256,
        trials.slice(0, 2),
        runs[2].snapshot_sha256,
      ];
      cohort.onVerified({
        anchor: digest(new TextEncoder().encode(canonical(anchor))),
        identities: runs.map((run) => [hash(run.run_sha256), hash(run.evidence_sha256)]),
      });
    }
    return {
      status: blockers.size ? "INSUFFICIENT" : "ATTESTATIONS_MATCHED",
      dataset,
      trust_sha256: pin,
      collection_sha256: ledger.collection_sha256,
      kind: "offline_provenance_v1",
      scope: "PINNED_STATEMENTS_ONLY",
      signatures: { collector: true, ledger: true },
      same_device: true,
      same_path: true,
      ledger_sha256: trust.ledger_sha256,
      windows,
      ledger: history,
      blockers: [...blockers],
    };
  };
}
