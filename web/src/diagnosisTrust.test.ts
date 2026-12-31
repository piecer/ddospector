// Local protocol tests: all observations and authorities are synthetic and disposable.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { defaults } from "./pages/runs/telemetry";
import { directorySource, runOffline } from "./diagnosisSdk";
import {
  decodeHistory,
  historyLimit,
  openHistory,
  openReceipt,
  receiptDifferences,
} from "./pages/runs/reviewFile";

const dir = mkdtempSync(join(tmpdir(), "diagnosis-trust-"));
const cli = join(dir, "diagnose.mjs");
const read = (file: string) => readFileSync(join(dir, file));
const write = (file: string, value: string | Buffer) => writeFileSync(join(dir, file), value);
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const run = (...args: string[]) => {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  // Every emitted history, including partial and held ones, must round-trip through the viewer.
  if (args[0].startsWith("--compare-reviews") && result.stdout) {
    expect(decodeHistory(new TextEncoder().encode(result.stdout))).toEqual(
      JSON.parse(result.stdout),
    );
  }
  return result;
};
const collector = generateKeyPairSync("ed25519");
const historian = generateKeyPairSync("ed25519");
const spki = (key: KeyObject) => key.export({ format: "der", type: "spki" }).toString("base64");
const mode = "--verify-provenance";
const phases = ["before", "after", "followup"];
const applied = 110000;
const target = { device_sha256: hash("asset"), path_sha256: hash("route") };
const points = {
  ingress: hash("left"),
  egress: hash("right"),
  events: hash("events"),
  service: hash("probe"),
  resources: hash("metrics"),
};

beforeAll(() => execFileSync(process.execPath, ["build-diagnosis.mjs", cli]), 25000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function receipt(name: string, data: unknown, key: KeyObject) {
  const bytes = JSON.stringify(data);
  write(name + ".json", bytes);
  write(name + ".sig", sign(null, Buffer.from(bytes), key));
  return hash(bytes);
}

function calibration(name: string, subject: string, error: number, until = 150000) {
  const raw = JSON.stringify({
    kind: "clock_bound_v1",
    subject_sha256: subject,
    reference_sha256: hash("clock-reference"),
    valid: [0, until],
    offset_ms: error,
    drift_ms: 0,
    resolution_ms: 0,
  });
  write(name + ".clock.json", raw);
  return hash(raw);
}

function fixture(offset = 0, policyName = "Local") {
  const policy = {
    name: policyName,
    version: 1,
    range: { minimum: 95, maximum: 100 },
    limits: defaults,
  };
  write("policy.json", JSON.stringify(policy));
  const policy_sha256 = hash(read("policy.json"));
  const trials = phases.map((phase, i) => {
    const at = 100 + i * 20 + offset;
    const start = at * 1000;
    for (const side of ["ingress", "egress"]) {
      const file = readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`);
      for (let pos = 24; pos < file.length; pos += 16 + file.readUInt32LE(pos + 8))
        file.writeUInt32LE(at, pos);
      write(`${phase}.${side}.pcap`, file);
    }
    write(`${phase}.events.csv`, `timestamp_ms,event\n${start + 3},DETECT`);
    write(
      `${phase}.service.csv`,
      `timestamp_ms,ok,latency_ms\n${start + 4},1,${[650, 300, 290][i]}`,
    );
    write(`${phase}.resources.csv`, `timestamp_ms,cpu_pct,memory_pct\n${start + 5},42,52`);
    function source(role: keyof typeof points, ext: string) {
      return {
        point_sha256: points[role],
        sha256: hash(read(`${phase}.${role}.${ext}`)) as string | null,
        coverage: [start - 5, start + 14],
        missed: 0 as number | null,
      };
    }
    return {
      phase,
      ...target,
      run_sha256: hash(`run-${i + offset * phases.length}`),
      snapshot_sha256: hash(`snapshot-${i}`),
      evidence_sha256: hash(`bundle-${i + offset * phases.length}`),
      config_sha256: hash(i === 0 ? "old" : "new"),
      window: [start, start + 9],
      clock_error_ms: 0 as number | null,
      clock_proof_sha256: calibration(phase, hash(`run-${i + offset * phases.length}`), 0) as
        string | null,
      sources: {
        ingress: source("ingress", "pcap"),
        egress: source("egress", "pcap"),
        events: source("events", "csv"),
        service: source("service", "csv"),
        resources: source("resources", "csv"),
      },
    };
  });
  const record = run("--record-change", "CHG-72", String(applied), "latency");
  expect(record.status, record.stderr).toBe(0);
  write("change.json", record.stdout);
  const collection = { kind: "collection_v1", dataset: "OBSERVATION", policy_sha256, trials };
  const ledger = {
    kind: "change_ledger_v1",
    ...target,
    reference: "CHG-72",
    applied_at_ms: applied,
    state: "APPLIED",
    change_sha256: hash(read("change.json")),
    collection_sha256: "",
    previous_config_sha256: hash("old"),
    applied_config_sha256: hash("new"),
    coverage: [99000, 141000 + offset * 1000],
    transitions: 1 as number | null,
    clock_error_ms: 0 as number | null,
    clock_proof_sha256: calibration("ledger", hash(read("change.json")), 0, 200000) as
      string | null,
  };
  const trust = {
    kind: "observation_trust_v1",
    dataset: "OBSERVATION",
    ...target,
    policy_sha256,
    points: { ...points },
    runs: trials.map(({ run_sha256, snapshot_sha256, evidence_sha256 }) => ({
      run_sha256,
      snapshot_sha256,
      evidence_sha256,
    })),
    collector_spki: spki(collector.publicKey),
    ledger_spki: spki(historian.publicKey),
    ledger_sha256: "",
    clock_source_sha256: hash("clock-reference"),
    max_clock_error_ms: 10,
  };
  function seal() {
    ledger.collection_sha256 = receipt("collection", collection, collector.privateKey);
    trust.ledger_sha256 = receipt("ledger", ledger, historian.privateKey);
    write("trust.json", JSON.stringify(trust));
    return hash(read("trust.json"));
  }
  function stage(folderName: string) {
    const pin = seal();
    const folder = join(dir, folderName);
    mkdirSync(folder, { recursive: true });
    const names = [
      "policy.json",
      "change.json",
      "trust.json",
      "collection.json",
      "ledger.json",
      "collection.sig",
      "ledger.sig",
      "ledger.clock.json",
    ];
    for (const phase of phases)
      for (const suffix of [
        "ingress.pcap",
        "egress.pcap",
        "resources.csv",
        "service.csv",
        "events.csv",
        "clock.json",
      ])
        names.push(`${phase}.${suffix}`);
    for (const name of names) copyFileSync(join(dir, name), join(folder, name));
    return pin;
  }
  return { collection, trials, trust, ledger, seal, stage };
}

it("binds the two independently signed statements to the expected runs and raw observations", () => {
  const f = fixture();
  const pin = f.seal();
  const result = run(mode, pin);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "REPEATED_RETURN",
    defense_verdict: null,
    change: { values: [650, 300, 290], causal_effect: null },
    provenance: {
      status: "ATTESTATIONS_MATCHED",
      dataset: "OBSERVATION",
      trust_sha256: pin,
      collection_sha256: hash(read("collection.json")),
      ledger_sha256: hash(read("ledger.json")),
      blockers: [],
    },
  });
  expect(result.stdout).not.toContain(f.trust.collector_spki);
  expect(result.stdout).not.toContain(target.device_sha256);
  expect(run(mode, pin).stdout).toBe(result.stdout);
  expect(JSON.parse(run("--verify-change").stdout)).not.toHaveProperty("provenance");
});

function rejected(pin: string, reason?: string) {
  const result = run(mode, pin);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain(dir);
  expect(result.stderr).not.toContain(target.device_sha256);
  if (reason) expect(result.stderr).toBe(`Provenance rejected: ${reason}.\n`);
}

function withheld(pin: string, blocker: string) {
  const result = run(mode, pin);
  expect(result.status, result.stderr).toBe(3);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    status: "INCONCLUSIVE",
    defense_verdict: null,
    provenance: { status: "INSUFFICIENT" },
    change: { result: null, next_action: "COLLECT_EVIDENCE", causal_effect: null },
  });
  expect(report.provenance.blockers).toContain(blocker);
  for (const row of report.trials.slice(1)) {
    expect(row).toMatchObject({ status: "INCONCLUSIVE", restored: [], progress: [] });
    expect(row.observed.changes).toBeNull();
  }
  expect(report.trials[2].followUp.issues).toEqual([]);
  expect(report.trials[0].findings[0].value).toBe(650);
  return report;
}

// Keep egress records clear of both window edges to isolate uncertainty in the trend.
function detectionSeries(before: number, after: number, followup: number) {
  const f = fixture();
  const egress = read("after.egress.pcap");
  for (let pos = 24; pos < egress.length; pos += 16 + egress.readUInt32LE(pos + 8)) {
    const micros = egress.readUInt32LE(pos + 4);
    egress.writeUInt32LE(2000 + Math.floor(micros / 2), pos + 4);
  }
  write("after.egress.pcap", egress);
  const middle = f.trials[1];
  middle.sources.egress.sha256 = hash(egress);
  middle.clock_error_ms = 1;
  middle.clock_proof_sha256 = calibration("after", middle.run_sha256, 1);
  for (const [index, delay] of [before, after, followup].entries()) {
    const row = f.trials[index];
    const file = `${row.phase}.events.csv`;
    write(file, `timestamp_ms,event\n${row.window[0] + delay},DETECT`);
    row.sources.events.sha256 = hash(read(file));
  }
  // An updated baseline requires a fresh record and the ledger's matching clock binding.
  const record = run("--record-change", "CHG-72", String(applied), "latency");
  expect(record.status).toBe(0);
  write("change.json", record.stdout);
  f.ledger.change_sha256 = hash(read("change.json"));
  f.ledger.clock_proof_sha256 = calibration("ledger", f.ledger.change_sha256, 0, 200000);
  return f.seal();
}

it("withholds equal nominal detection delays when the direction could change", () => {
  const pin = detectionSeries(3, 3, 3);
  const ordinary = run("--verify-change");
  expect(JSON.parse(ordinary.stdout).status).toBe("REPEATED_RETURN");
  const result = run(mode, pin);
  const doc = JSON.parse(result.stdout);
  expect(
    doc.provenance.windows.map((w: { detection_range_ms: number[] }) => w.detection_range_ms),
  ).toEqual([
    [3, 3],
    [1, 5],
    [3, 3],
  ]);
  expect(result.status, doc.status).toBe(3);
  const held = withheld(pin, "after:DETECTION_TREND");
  expect(held.provenance.blockers).toEqual(["after:DETECTION_TREND", "followup:DETECTION_TREND"]);
});

it("treats touching detection intervals as ambiguous on either adjacent comparison", () => {
  const first = withheld(detectionSeries(5, 3, 0), "after:DETECTION_TREND");
  expect(first.provenance.blockers).toEqual(["after:DETECTION_TREND"]);
  const second = withheld(detectionSeries(6, 3, 5), "followup:DETECTION_TREND");
  expect(second.provenance.blockers).toEqual(["followup:DETECTION_TREND"]);
});

it("keeps strict improvement and deterioration when detection intervals are disjoint", () => {
  const recovery = run(mode, detectionSeries(6, 3, 0));
  expect(recovery.status).toBe(0);
  expect(JSON.parse(recovery.stdout).status).toBe("REPEATED_RETURN");
  const regression = run(mode, detectionSeries(0, 3, 6));
  expect(regression.status).toBe(1);
  expect(JSON.parse(regression.stdout).trials[2].followUp.worsened).toContain("detection");
});

it("checks the actual clock receipt, its bound, validity and run link", () => {
  const f = fixture();
  const row = f.trials[1];
  const pin = f.seal();
  write("after.clock.json", "{}");
  rejected(pin, "CLOCK_DIGEST");
  row.clock_proof_sha256 = calibration("after", f.trials[2].run_sha256, 0);
  rejected(f.seal(), "CLOCK_BINDING");
  row.clock_proof_sha256 = calibration("after", row.run_sha256, 1, 120008);
  rejected(f.seal(), "CLOCK_BOUND");
  row.clock_error_ms = 1;
  withheld(f.seal(), "after:CLOCK_VALIDITY");
  row.clock_error_ms = 0;
  row.clock_proof_sha256 = calibration("after", row.run_sha256, 0);
  expect(run(mode, f.seal()).status).toBe(0);
});

it("withholds a recovery if uncertainty moves observations over the window or deadline", () => {
  const f = fixture();
  const row = f.trials[1];
  row.clock_error_ms = 1;
  const edge = withheld(f.seal(), "after:egress:TIME_BOUNDARY");
  expect(edge.provenance.windows[1].detection_range_ms).toEqual([1, 5]);
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120001,1,300");
  row.sources.service.sha256 = hash(read("after.service.csv"));
  withheld(f.seal(), "after:service:TIME_BOUNDARY");
  write("after.events.csv", "timestamp_ms,event\n120001,DETECT");
  row.sources.events.sha256 = hash(read("after.events.csv"));
  withheld(f.seal(), "after:DETECTION_UNCERTAIN");
});

it("does not certify a favorable retest with extra configuration changes, losses or stale coverage", () => {
  const f = fixture();
  f.ledger.transitions = 2;
  withheld(f.seal(), "CHANGE_COUNT");
  f.ledger.transitions = 1;
  f.ledger.coverage[1] = 140008;
  withheld(f.seal(), "LEDGER_COVERAGE");
  f.ledger.coverage[1] = 140009;
  f.trials[2].sources.ingress.missed = 1;
  withheld(f.seal(), "followup:ingress:LOSS");
  f.trials[2].sources.ingress.missed = 0;
  f.trials[0].sources.resources.coverage[1] = 100008;
  withheld(f.seal(), "before:resources:COVERAGE");
  f.trials[0].sources.resources.coverage[1] = 100009;
  expect(run(mode, f.seal()).status).toBe(0);
  f.trials[2].clock_proof_sha256 = null;
  withheld(f.seal(), "followup:NO_CLOCK_PROOF");
});

it("holds the signed ledger if its clock interval touches an observation", () => {
  const f = fixture();
  f.trust.max_clock_error_ms = 10000;
  f.ledger.coverage = [85000, 155000];
  f.ledger.clock_error_ms = 9991;
  const held = withheld(f.seal(), "CHANGE_TIME");
  expect(held.provenance.blockers).toEqual(["CHANGE_TIME"]);
  f.ledger.clock_error_ms = 9990;
  expect(run(mode, f.seal()).status).toBe(0);
  f.trust.max_clock_error_ms = 9989;
  withheld(f.seal(), "ledger:CLOCK_LIMIT");
});

it("keeps signed synthetic statements out of the observation decision", () => {
  const f = fixture();
  f.collection.dataset = "SYNTHETIC";
  rejected(f.seal(), "DATASET");
  f.trust.dataset = "SYNTHETIC";
  withheld(f.seal(), "SYNTHETIC");
});

it("requires a separately supplied pin and two distinct, role-specific verification keys", () => {
  const f = fixture();
  const pin = f.seal();
  expect(run(mode).status).toBe(2);
  rejected(hash("wrong"), "TRUST_PIN");
  rejected(pin.toUpperCase(), "SCHEMA");
  write("trust.json", Buffer.concat([read("trust.json"), Buffer.from(" ")]));
  rejected(pin, "TRUST_PIN");
  f.trust.collector_spki = spki(historian.publicKey);
  rejected(f.seal(), "SIGNER");
  f.trust.collector_spki = spki(collector.publicKey);
  for (const name of ["collection", "ledger"]) {
    const p = f.seal();
    write(`${name}.sig`, read(name === "collection" ? "ledger.sig" : "collection.sig"));
    rejected(p, "SIGNATURE");
    f.seal();
    write(`${name}.json`, Buffer.concat([read(`${name}.json`), Buffer.from(" ")]));
    rejected(p, "SIGNATURE");
  }
  f.seal();
  receipt("ledger", { ...f.ledger, transitions: 2 }, historian.privateKey);
  rejected(pin, "RECEIPT_PIN");
  f.seal();
  receipt("collection", { ...f.collection, dataset: "SYNTHETIC" }, collector.privateKey);
  rejected(pin, "RECEIPT_PIN");
});

it("does not accept a new ledger reference or edits to otherwise comparable raw bytes", () => {
  const f = fixture();
  const pin = f.seal();
  write("change.json", read("change.json").toString().replace("CHG-72", "CHG-73"));
  expect(run("--verify-change").status).toBe(0);
  rejected(pin, "CHANGE");
  fixture();
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120004,1,301");
  rejected(pin, "SOURCE_DIGEST");
  fixture();
  write("policy.json", read("policy.json").toString() + "\n");
  rejected(pin, "POLICY");
});

it("checks all five file bindings per phase independently of valid signatures", () => {
  const f = fixture();
  for (const trial of f.trials) {
    for (const source of Object.values(trial.sources)) {
      const original = source.sha256;
      source.sha256 = hash("other-file");
      rejected(f.seal(), "SOURCE_DIGEST");
      source.sha256 = original;
    }
  }
  expect(run(mode, f.seal()).status).toBe(0);
});

type Fixture = ReturnType<typeof fixture>;
const contradictions: [string, string, (f: Fixture) => void][] = [
  ["different device", "DEVICE", (f) => (f.trials[1].device_sha256 = hash("device-b"))],
  ["different route", "PATH", (f) => (f.trials[2].path_sha256 = hash("route-b"))],
  ["ledger device", "DEVICE", (f) => (f.ledger.device_sha256 = hash("device-b"))],
  [
    "reversed taps",
    "COLLECTION_POINT",
    (f) => (f.trials[1].sources.egress.point_sha256 = points.ingress),
  ],
  ["same tap", "DIRECTION", (f) => (f.trust.points.egress = points.ingress)],
  ["cross-run mix", "RUN_BINDING", (f) => (f.trials[2].run_sha256 = hash("run-0"))],
  ["another snapshot", "RUN_BINDING", (f) => (f.trials[1].snapshot_sha256 = hash("s"))],
  ["another bundle", "RUN_BINDING", (f) => (f.trials[0].evidence_sha256 = hash("e"))],
  ["reused run", "REUSED_RUN", (f) => (f.trust.runs[2].run_sha256 = hash("run-0"))],
  ["misordered phases", "RUN_BINDING", (f) => (f.trials[1].phase = "before")],
  ["wrong window", "WINDOW", (f) => (f.trials[2].window[1] = 140008)],
  ["not applied", "CONFIG_CHANGE", (f) => (f.ledger.state = "PLANNED")],
  ["reverted config", "CONFIG_CHANGE", (f) => (f.trials[2].config_sha256 = hash("old"))],
  ["identical config", "CONFIG_CHANGE", (f) => (f.ledger.applied_config_sha256 = hash("old"))],
  ["wrong change clock", "CHANGE", (f) => (f.ledger.applied_at_ms = 110001)],
  [
    "different clock reference",
    "CLOCK_BINDING",
    (f) => (f.trust.clock_source_sha256 = hash("wrong")),
  ],
  ["extra claim", "SCHEMA", (f) => Object.assign(f.ledger, { approved: true })],
];
it.each(contradictions)("rejects a signed mismatch: %s", (_name, code, mutate) => {
  const f = fixture();
  mutate(f);
  rejected(f.seal(), code);
});

it("keeps an authenticated CPU regression separate from the latency result", () => {
  const f = fixture();
  write("followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n140005,94,52");
  f.trials[2].sources.resources.sha256 = hash(read("followup.resources.csv"));
  const result = run(mode, f.seal());
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    provenance: { status: "ATTESTATIONS_MATCHED" },
    status: "REVIEW",
    change: { result: "REPEATED_RETURN", causal_effect: null },
  });
});

it("distinguishes a disclosed missing channel from dropping a signed file", () => {
  const f = fixture();
  rmSync(join(dir, "after.resources.csv"));
  rejected(f.seal(), "SOURCE_DIGEST");
  f.trials[1].sources.resources.sha256 = null;
  withheld(f.seal(), "after:resources:MISSING");
});

it("reports checkable scope and timing by phase without disclosing equipment identifiers", () => {
  const f = fixture();
  const result = run(mode, f.seal());
  const proof = JSON.parse(result.stdout).provenance;
  expect(proof).toMatchObject({
    kind: "offline_provenance_v1",
    scope: "PINNED_STATEMENTS_ONLY",
    signatures: { collector: true, ledger: true },
    same_device: true,
    same_path: true,
    ledger: { transitions: 1, coverage: [99000, 141000], clock_error_ms: 0 },
  });
  expect(proof.windows[1]).toMatchObject({
    phase: "after",
    start: 120000,
    end: 120009,
    clock_error_ms: 0,
    detection_range_ms: [3, 3],
    sources: { service: { coverage: [119995, 120014], missed: 0 } },
  });
  for (const value of [
    f.trials[0].run_sha256,
    points.ingress,
    f.ledger.applied_config_sha256,
    target.path_sha256,
  ])
    expect(result.stdout).not.toContain(value);
});

it("retains a signed but empty channel as missing evidence, not a successful recovery", () => {
  const f = fixture();
  write("after.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n");
  f.trials[1].sources.resources.sha256 = hash(read("after.resources.csv"));
  withheld(f.seal(), "after:resources:EMPTY");
});

it("never upgrades a known sample file even in a re-signed mixture", () => {
  const f = fixture();
  write("followup.egress.pcap", readFileSync("public/evidence-samples-v1/complete-egress.pcap"));
  f.trials[2].sources.egress.sha256 = hash(read("followup.egress.pcap"));
  withheld(f.seal(), "followup:egress:CATALOG_SAMPLE");
});
// The review queue has no labels, accuracy benchmark or imported diagnosis reports.
const batch = "--review-batch";
function manifest(trust_sha256: string[], dataset = "OBSERVATION") {
  const raw = JSON.stringify({ kind: "offline_review_batch_v1", dataset, trust_sha256 });
  write("review.json", raw);
  return hash(raw);
}

const intake = "--ingest";
const inbox = join(dir, "inbox");
function freshInbox() {
  rmSync(inbox, { recursive: true, force: true });
  mkdirSync(inbox);
}

const bindMode = "--check-binding";
const assetOwner = generateKeyPairSync("ed25519");
const changeOwner = generateKeyPairSync("ed25519");
function registry(
  size = 1,
  synthetic = false,
  prepare?: (f: Fixture) => void,
  splitPolicies = false,
) {
  freshInbox();
  const dataset = synthetic ? "SYNTHETIC" : "OBSERVATION";
  const items = Array.from({ length: size }, (_, i) => {
    const f = fixture(i, splitPolicies ? `Policy ${i}` : "Local");
    f.collection.dataset = f.trust.dataset = dataset;
    prepare?.(f);
    const pin = f.stage(`inbox/hidden-${size - i}`);
    return {
      pin,
      asset: {
        ...target,
        points: { ...points },
        clock_source_sha256: hash("clock-reference"),
        coverage: [99000, 150000] as number[] | null,
        runs: f.trials.map((row) => ({
          phase: row.phase,
          run_sha256: row.run_sha256,
          snapshot_sha256: row.snapshot_sha256,
          evidence_sha256: row.evidence_sha256,
          config_sha256: row.config_sha256,
          window: [...row.window],
        })),
      },
      change: {
        ...target,
        change_sha256: f.ledger.change_sha256,
        applied_at_ms: applied,
        previous_config_sha256: hash("old"),
        applied_config_sha256: hash("new"),
        coverage: [99000, 150000] as number[] | null,
        transitions: 1 as number | null,
      },
    };
  });
  const batch_sha256 = manifest(
    items.map((row) => row.pin),
    dataset,
  );
  const header = { dataset, batch_sha256 };
  const assets = {
    ...header,
    kind: "asset_register_v1",
    cases: items.map(({ pin, asset }) => ({
      trust_sha256: pin,
      record: asset as typeof asset | null,
    })),
  };
  const changes = {
    ...header,
    kind: "change_register_v1",
    cases: items.map(({ pin, change }) => ({
      trust_sha256: pin,
      record: change as typeof change | null,
    })),
  };
  function seal(a = assetOwner, b = changeOwner, approved = header) {
    const raw = JSON.stringify({
      ...approved,
      kind: "offline_binding_v1",
      asset_spki: spki(a.publicKey),
      change_spki: spki(b.publicKey),
      assets_sha256: receipt("assets", assets, a.privateKey),
      changes_sha256: receipt("changes", changes, b.privateKey),
    });
    write("binding.json", raw);
    return hash(raw);
  }
  const check = () => run(synthetic ? "--check-binding-synthetic" : bindMode, batch_sha256, seal());
  return { batch_sha256, assets, changes, seal, check };
}

// The tests use generated signatures for both contract modes, never field data.
function pluginSource(count: number) {
  return {
    version: 1 as const,
    listCases: () => Array.from({ length: count }, (_, i) => `hidden-${i + 1}`),
    readRoot: (name: string) => read(name),
    readCase: (id: string, name: string) => read(`inbox/${id}/${name}`),
  };
}

it("plugin SDK replays a synthetic queue using only explicitly supplied bytes", async () => {
  const sample = registry(2, true);
  const expected = run("--ingest-synthetic", sample.batch_sha256);
  expect(expected.status).toBe(3);
  const result = await runOffline(pluginSource(2), {
    operation: "ingest",
    dataset: "SYNTHETIC",
    batch_sha256: sample.batch_sha256,
  });
  expect(result).toEqual({ exit: 3, output: expected.stdout });
  expect(result.output).not.toContain("hidden-");
});

it("plugin SDK preserves both independent register warnings and holds", async () => {
  const r = registry(2, true);
  r.assets.cases[0].record!.device_sha256 = hash("another-device");
  r.changes.cases[1].record = null;
  const pin = r.seal();
  const expected = run("--check-binding-synthetic", r.batch_sha256, pin);
  expect(expected.status).toBe(1);
  const actual = await runOffline(pluginSource(2), {
    operation: "check-binding",
    dataset: "SYNTHETIC",
    batch_sha256: r.batch_sha256,
    binding_sha256: pin,
  });
  expect(actual).toEqual({ exit: 1, output: expected.stdout });
  expect(JSON.parse(actual.output).counts).toMatchObject({ mismatch: 1, unconfirmed: 1 });
});

it("plugin SDK scores reversed labels and two policies without any filesystem fallback", async () => {
  const c = labeledCohort(2, false, undefined, true);
  c.cases.reverse();
  const pin = c.seal();
  const expected = run(cohortMode, pin);
  expect(expected.status).toBe(0);
  const tables = new Map<string, Buffer>();
  for (const key of [
    "cohort.json",
    "review.json",
    "binding.json",
    "assets.json",
    "assets.sig",
    "changes.json",
    "changes.sig",
    "benchmark.json",
    "truth.json",
    "truth.sig",
  ])
    tables.set(key, read(key));
  for (const id of ["hidden-1", "hidden-2"])
    for (const leaf of readdirSync(join(inbox, id)))
      tables.set(`${id}:${leaf}`, read(`inbox/${id}/${leaf}`));
  const request = {
    operation: "score-cohort",
    dataset: "OBSERVATION",
    cohort_sha256: pin,
  } as const;
  const source = {
    version: 1 as const,
    listCases: () => ["B", "A"],
    readRoot: (leaf: string) => tables.get(leaf),
    readCase: (id: string, leaf: string) => tables.get(`hidden-${id === "B" ? 1 : 2}:${leaf}`),
  };
  expect(await runOffline(source, request)).toEqual({ exit: 0, output: expected.stdout });
  tables.delete("hidden-1:ledger.sig");
  expect(await runOffline(source, request)).toMatchObject({ exit: 2, output: "" });
});

it("plugin SDK reports adapter failure without disclosing private values or mixing data sets", async () => {
  const r = registry(2, true);
  const request = {
    operation: "ingest",
    dataset: "SYNTHETIC",
    batch_sha256: r.batch_sha256,
  } as const;
  const source = pluginSource(2);
  const fail = {
    ...source,
    readCase(id: string, name: string) {
      if (id === "hidden-1" && name === "after.resources.csv") throw Error("private: store down");
      return source.readCase(id, name);
    },
  };
  expect(await runOffline(fail, request)).toEqual({ exit: 2, output: "", error: "SOURCE" });
  expect(await runOffline(source, { ...request, dataset: "OBSERVATION" })).toEqual({
    exit: 2,
    output: "",
    error: "INVALID_INPUT",
  });
  expect(await runOffline(source, request)).toMatchObject({ exit: 3 });
});

it("plugin directory and split example return the direct CLI bytes for every signed mode", async () => {
  const c = labeledCohort(2, true);
  c.cases.reverse();
  const pin = c.seal();
  const batchPin = c.r.batch_sha256;
  const register = hash(read("binding.json"));
  const file = directorySource(dir);
  const site = mkdtempSync(join(dir, "private-site-"));
  for (const leaf of ["observations", "registers", "assessment"]) mkdirSync(join(site, leaf));
  for (const leaf of ["review.json", "inbox"])
    cpSync(join(dir, leaf), join(site, "observations", leaf), { recursive: true });
  for (const leaf of ["binding.json", "assets.json", "assets.sig", "changes.json", "changes.sig"])
    copyFileSync(join(dir, leaf), join(site, "registers", leaf));
  for (const leaf of ["truth.json", "truth.sig", "benchmark.json", "cohort.json"])
    copyFileSync(join(dir, leaf), join(site, "assessment", leaf));
  const kit = mkdtempSync(join(dir, "example-"));
  execFileSync(process.execPath, ["build-diagnosis.mjs", join(kit, "offline-sdk.mjs"), "--sdk"]);
  for (const script of ["split-source.mjs", "check.mjs"])
    copyFileSync(join("..", "examples", "offline-plugin", script), join(kit, script));
  const runSite = (...args: string[]) =>
    spawnSync(process.execPath, [join(kit, "check.mjs"), site, ...args], {
      encoding: "utf8",
      cwd: kit,
    });
  const commands = [
    [
      "--ingest-synthetic",
      [batchPin],
      { operation: "ingest", dataset: "SYNTHETIC", batch_sha256: batchPin },
    ],
    [
      "--check-binding-synthetic",
      [batchPin, register],
      {
        operation: "check-binding",
        dataset: "SYNTHETIC",
        batch_sha256: batchPin,
        binding_sha256: register,
      },
    ],
    [
      "--score-cohort-synthetic",
      [pin],
      { operation: "score-cohort", dataset: "SYNTHETIC", cohort_sha256: pin },
    ],
  ] as const;
  for (const [flag, pins, request] of commands) {
    const expected = run(flag, ...pins);
    expect(expected.status).toBe(3);
    expect(await runOffline(file, request)).toEqual({ exit: 3, output: expected.stdout });
    const result = runSite(flag, ...pins);
    expect([result.status, result.stderr, result.stdout]).toEqual([3, "", expected.stdout]);
  }
  expect(runSite("--check-binding", batchPin, register)).toMatchObject({ status: 2, stdout: "" });
  expect(runSite("--ingest-synthetic", batchPin, register)).toMatchObject({
    status: 2,
    stdout: "",
  });
  const active = join(site, "registers", "changes.sig");
  unlinkSync(active);
  symlinkSync(join(dir, "changes.sig"), active);
  const bad = runSite("--check-binding-synthetic", batchPin, register);
  expect(bad).toMatchObject({ status: 2, stdout: "" });
  expect(bad.stderr).not.toContain(site);
}, 25000);

it("plugin directory rejects links at the root, inbox, case and optional channel", async () => {
  const sample = registry(1, true);
  const request = {
    operation: "ingest",
    dataset: "SYNTHETIC",
    batch_sha256: sample.batch_sha256,
  } as const;
  const link = join(dir, "shortcut");
  symlinkSync(dir, link, "dir");
  expect(() => directorySource(link)).toThrow();
  const adapter = directorySource(dir);
  for (const item of ["inbox", "inbox/hidden-1", "inbox/hidden-1/after.events.csv"]) {
    const file = join(dir, item);
    renameSync(file, file + ".saved");
    try {
      symlinkSync(file + ".saved", file);
      expect(await runOffline(adapter, request)).toMatchObject({ exit: 2, output: "" });
    } finally {
      unlinkSync(file);
      renameSync(file + ".saved", file);
    }
  }
  expect(() => adapter.readCase("..", "trust.json", 8192)).toThrow();
  expect(() => adapter.readRoot("../policy.json", 4096)).toThrow();
  expect((await runOffline(adapter, request)).exit).toBe(3);
});

it("plugin SDK validates membership, byte limits and signed bytes before returning a queue", async () => {
  const sample = registry(2, true);
  const request = {
    operation: "ingest",
    dataset: "SYNTHETIC",
    batch_sha256: sample.batch_sha256,
  } as const;
  const src = pluginSource(2);
  const names = src.listCases();
  for (const list of [
    [],
    [names[0]],
    [...names, names[1]],
    ["../hidden-1"],
    [""],
    Array(17).fill("repeated"),
  ]) {
    expect(await runOffline({ ...src, listCases: () => list }, request)).toMatchObject({
      exit: 2,
      output: "",
    });
  }
  let discovered = false;
  const fail = {
    ...src,
    listCases: () => {
      discovered = true;
      return names;
    },
  };
  expect(await runOffline(fail, { ...request, batch_sha256: hash("unapproved") })).toMatchObject({
    exit: 2,
    output: "",
  });
  expect(discovered).toBe(false);
  for (const leaf of [
    "trust.json",
    "collection.sig",
    "after.events.csv",
    "ledger.sig",
    "followup.clock.json",
    "before.ingress.pcap",
  ]) {
    const bad = {
      ...src,
      readCase: (id: string, name: string, limit: number) =>
        id === "hidden-1" && name === leaf ? new Uint8Array(limit + 1) : src.readCase(id, name),
    };
    expect(await runOffline(bad, request)).toEqual({ exit: 2, output: "", error: "SOURCE" });
  }
  const corrupt = {
    ...src,
    readCase: (id: string, name: string) =>
      id === "hidden-1" && name === "ledger.sig" ? Buffer.alloc(64) : src.readCase(id, name),
  };
  expect(await runOffline(corrupt, request)).toEqual({
    exit: 2,
    output: "",
    error: "INVALID_INPUT",
  });
});

it("plugin SDK snapshots each response and separates simultaneous adapters", async () => {
  const sample = registry(2, true);
  const request = {
    operation: "ingest",
    dataset: "SYNTHETIC",
    batch_sha256: sample.batch_sha256,
  } as const;
  const expected = run("--ingest-synthetic", request.batch_sha256);
  expect(expected.status).toBe(3);
  const src = pluginSource(2);
  const scratch = Buffer.alloc(65536);
  const pooled = {
    ...src,
    readCase(id: string, name: string) {
      const value = src.readCase(id, name);
      scratch.fill(0);
      scratch.set(value);
      return scratch.subarray(0, value.length);
    },
  };
  const bad = { ...src, readRoot: () => undefined };
  const results = await Promise.all([runOffline(pooled, request), runOffline(bad, request)]);
  expect(results[0]).toEqual({ exit: 3, output: expected.stdout });
  expect(results[1]).toEqual({ exit: 2, output: "", error: "SOURCE" });
});

it("plugin SDK uses one immutable case list even if a reader reuses its own array", async () => {
  const sample = registry(1, true);
  const source = pluginSource(1);
  const ids = ["hidden-1", "unapproved"];
  let seen = 0;
  const result = await runOffline(
    {
      ...source,
      listCases: () => ids,
      readCase(id, name) {
        if (name === "trust.json" && ++seen === 1) ids.pop();
        return source.readCase(id, name);
      },
    },
    { operation: "ingest", dataset: "SYNTHETIC", batch_sha256: sample.batch_sha256 },
  );
  expect(result).toMatchObject({ exit: 2, output: "" });
});

it("plugin SDK keeps a signed absent channel distinct from a late source failure", async () => {
  const sample = registry(1, true, (f) => {
    f.trials[1].sources.resources.sha256 = null;
  });
  unlinkSync(join(inbox, "hidden-1", "after.resources.csv"));
  const expected = run("--ingest-synthetic", sample.batch_sha256);
  expect(expected.status).toBe(3);
  expect(
    await runOffline(directorySource(dir), {
      operation: "ingest",
      dataset: "SYNTHETIC",
      batch_sha256: sample.batch_sha256,
    }),
  ).toEqual({ exit: 3, output: expected.stdout });
});

it("plugin SDK rejects async sources without accepting their promise as data", async () => {
  const sample = registry(1, true);
  const source = pluginSource(1);
  const broken = {
    ...source,
    listCases: async () => {
      throw Error("private source failure");
    },
  };
  // JS callers can accidentally return a Promise despite the synchronous TS contract.
  const result = await runOffline(broken as unknown as typeof source, {
    operation: "ingest",
    dataset: "SYNTHETIC",
    batch_sha256: sample.batch_sha256,
  });
  expect(result).toEqual({ exit: 2, output: "", error: "SOURCE" });
});

it("asset and ledger binding checks signed registers in manifest order against the actual queue", () => {
  const r = registry(2);
  r.assets.cases.reverse();
  const expected = run(intake, r.batch_sha256);
  expect(expected.status).toBe(0);
  const pin = r.seal();
  const result = run(bindMode, r.batch_sha256, pin);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    kind: "offline_binding_check_v1",
    scope: "PINNED_RECORDS_ONLY",
    dataset: "OBSERVATION",
    batch_sha256: r.batch_sha256,
    binding_sha256: pin,
    queue_sha256: hash(expected.stdout),
    queue_status: "REPEATED_RETURN",
    status: "MATCH",
    incomplete: false,
    defense_verdict: null,
    counts: { total: 2, matched: 2, mismatch: 0, unconfirmed: 0 },
    cases: [1, 2].map((number) => ({ number, status: "MATCH", mismatches: [], unknown: [] })),
  });
  expect(run(bindMode, r.batch_sha256, pin).stdout).toBe(result.stdout);
});

type Register = ReturnType<typeof registry>;
type AssetRow = NonNullable<Register["assets"]["cases"][number]["record"]>;
type ChangeRow = NonNullable<Register["changes"]["cases"][number]["record"]>;
const wrongReference = hash("not the observed reference");
const bindingMismatches: [string, (a: AssetRow, c: ChangeRow) => void][] = [
  ["ASSET_DEVICE", (a) => (a.device_sha256 = wrongReference)],
  ["ASSET_PATH", (a) => (a.path_sha256 = wrongReference)],
  ["ASSET_CLOCK", (a) => (a.clock_source_sha256 = wrongReference)],
  ["POINT:events", (a) => (a.points.events = wrongReference)],
  ["POINT:egress", (a) => (a.points.egress = wrongReference)],
  ["before:RUN", (a) => (a.runs[0].run_sha256 = wrongReference)],
  ["followup:SNAPSHOT", (a) => (a.runs[2].snapshot_sha256 = wrongReference)],
  ["after:EVIDENCE", (a) => (a.runs[1].evidence_sha256 = wrongReference)],
  ["before:WINDOW", (a) => a.runs[0].window[1]++],
  ["followup:WINDOW", (a) => a.runs[2].window[0]--],
  ["before:CONFIG", (a) => (a.runs[0].config_sha256 = wrongReference)],
  ["after:CONFIG", (a) => (a.runs[1].config_sha256 = wrongReference)],
  ["followup:CONFIG", (a) => (a.runs[2].config_sha256 = wrongReference)],
  ["CHANGE_DEVICE", (_, c) => (c.device_sha256 = wrongReference)],
  ["CHANGE_PATH", (_, c) => (c.path_sha256 = wrongReference)],
  ["CHANGE_RECORD", (_, c) => (c.change_sha256 = wrongReference)],
  ["CHANGE_TIME", (_, c) => c.applied_at_ms++],
  ["PREVIOUS_CONFIG", (_, c) => (c.previous_config_sha256 = wrongReference)],
  ["APPLIED_CONFIG", (_, c) => (c.applied_config_sha256 = wrongReference)],
];
it.each(bindingMismatches)(
  "binding mismatch identifies %s even with an intact observation",
  (code, alter) => {
    const r = registry();
    alter(r.assets.cases[0].record!, r.changes.cases[0].record!);
    const result = r.check();
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "MISMATCH",
      queue_status: "REPEATED_RETURN",
      defense_verdict: null,
      counts: { mismatch: 1, matched: 0 },
      cases: [{ number: 1, status: "MISMATCH", mismatches: [code], unknown: [] }],
    });
    expect(result.stdout).not.toContain(wrongReference);
  },
);

it("binding mismatch keeps separate unknowns and does not credit an absent register entry", () => {
  const r = registry(3);
  r.assets.cases[0].record = null;
  r.changes.cases[0].record!.path_sha256 = wrongReference;
  r.changes.cases[1].record = null;
  const result = r.check();
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "MISMATCH",
    incomplete: true,
    counts: { total: 3, mismatch: 1, unconfirmed: 1, matched: 1 },
    cases: [
      { number: 1, status: "MISMATCH", mismatches: ["CHANGE_PATH"], unknown: ["ASSET_RECORD"] },
      { number: 2, status: "UNCONFIRMED", unknown: ["CHANGE_RECORD"] },
      { number: 3, status: "MATCH" },
    ],
  });
});

it("binding holds two missing records without turning a clean queue into a match", () => {
  const r = registry();
  r.assets.cases[0].record = null;
  r.changes.cases[0].record = null;
  const result = r.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "UNCONFIRMED",
    incomplete: true,
    counts: { matched: 0, unconfirmed: 1 },
    cases: [{ unknown: ["ASSET_RECORD", "CHANGE_RECORD"] }],
  });
});

const partialRegisters: [string, (a: AssetRow, c: ChangeRow) => void][] = [
  ["ASSET_COVERAGE", (a) => (a.coverage = null)],
  ["ASSET_COVERAGE", (a) => (a.coverage = [100001, 150000])],
  ["ASSET_COVERAGE", (a) => (a.coverage = [99000, 140008])],
  ["CHANGE_COVERAGE", (_, c) => (c.coverage = null)],
  ["CHANGE_COVERAGE", (_, c) => (c.coverage = [99000, 140008])],
  ["CHANGE_COUNT", (_, c) => (c.transitions = null)],
];
it.each(partialRegisters)("binding holds incomplete %s at row %#", (code, alter) => {
  const r = registry();
  alter(r.assets.cases[0].record!, r.changes.cases[0].record!);
  const result = r.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "UNCONFIRMED",
    incomplete: true,
    cases: [{ unknown: [code] }],
  });
});

it("binding mismatch compares transition counts only for the same ledger interval", () => {
  const r = registry();
  const change = r.changes.cases[0].record!;
  change.transitions = 2;
  change.coverage = [99000, 141000];
  const conflict = r.check();
  expect(conflict.status, conflict.stderr).toBe(1);
  expect(JSON.parse(conflict.stdout).cases[0].mismatches).toEqual(["CHANGE_COUNT"]);
  change.coverage = [99000, 142000];
  const held = r.check();
  expect(held.status, held.stderr).toBe(3);
  expect(JSON.parse(held.stdout).cases[0].unknown).toEqual(["CHANGE_COUNT"]);
});

it("binding uses all observation windows and their individual clock bounds for coverage", () => {
  const r = registry(1, false, (f) => {
    f.trials[1].clock_error_ms = 21000;
    f.trials[1].clock_proof_sha256 = calibration("after", f.trials[1].run_sha256, 21000);
  });
  r.assets.cases[0].record!.coverage = [100000, 140009];
  r.changes.cases[0].record!.coverage = [100000, 140009];
  const result = r.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout).cases[0].unknown).toEqual([
    "ASSET_COVERAGE",
    "CHANGE_COVERAGE",
    "OBSERVATION_HELD",
  ]);
});

it("binding accepts exact closed coverage and cannot clear an existing observation hold", () => {
  const r = registry(1, false, (f) => {
    f.trials[1].sources.events.missed = 1;
  });
  r.assets.cases[0].record!.coverage = [100000, 140009];
  r.changes.cases[0].record!.coverage = [100000, 140009];
  const result = r.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "UNCONFIRMED",
    queue_status: "INCONCLUSIVE",
    incomplete: true,
    cases: [{ unknown: ["OBSERVATION_HELD"] }],
  });
});

it("binding does not hide a recurrence when the external records are missing", () => {
  const r = registry(1, false, (f) => {
    write("followup.service.csv", "timestamp_ms,ok,latency_ms\n140004,1,525");
    f.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  });
  r.assets.cases[0].record = null;
  const result = r.check();
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "UNCONFIRMED",
    queue_status: "RECURRENCE",
    incomplete: true,
    defense_verdict: null,
  });
});

function bindingError(batchPin: string, pin: string, code: string) {
  const result = run(bindMode, batchPin, pin);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(`Provenance rejected: ${code}.\n`);
}

it("binding rejects wrong signer, pin, signature or scope before issuing any comparison", () => {
  const r = registry();
  bindingError(r.batch_sha256, wrongReference, "BINDING_PIN");
  bindingError(wrongReference, r.seal(), "REGISTER_SCOPE");
  bindingError(r.batch_sha256, r.seal(assetOwner, assetOwner), "REGISTER_SIGNER");
  bindingError(r.batch_sha256, r.seal(collector), "REGISTER_SIGNER");
  bindingError(r.batch_sha256, r.seal(assetOwner, historian), "REGISTER_SIGNER");
  const pin = r.seal();
  write("changes.sig", Buffer.alloc(64));
  bindingError(r.batch_sha256, pin, "SIGNATURE");
  r.changes.batch_sha256 = wrongReference;
  bindingError(r.batch_sha256, r.seal(), "REGISTER_SCOPE");
  r.changes.batch_sha256 = r.batch_sha256;
  r.assets.dataset = "SYNTHETIC";
  bindingError(r.batch_sha256, r.seal(), "REGISTER_SCOPE");
});

it("binding rejects duplicate, omitted or unlisted records instead of cross-matching by position", () => {
  const r = registry(2);
  r.changes.cases.pop();
  bindingError(r.batch_sha256, r.seal(), "REGISTER_CASE");
  r.changes.cases.push(r.changes.cases[0]);
  bindingError(r.batch_sha256, r.seal(), "REGISTER_CASE");
  r.changes.cases[1] = { trust_sha256: r.assets.cases[1].trust_sha256, record: null };
  r.assets.cases.push({ trust_sha256: wrongReference, record: null });
  bindingError(r.batch_sha256, r.seal(), "REGISTER_CASE");
});

it("binding rejects a last-case ledger failure even after an earlier register mismatch", () => {
  const r = registry(2);
  r.assets.cases[0].record!.path_sha256 = wrongReference;
  write("inbox/hidden-1/ledger.sig", Buffer.alloc(64));
  bindingError(r.batch_sha256, r.seal(), "SIGNATURE");
});

it("binding rejects a malformed final register and a linked input without exposing the path", () => {
  const r = registry(2);
  r.changes.cases[1].record!.coverage = [120000, 110000];
  bindingError(r.batch_sha256, r.seal(), "SCHEMA");
  r.changes.cases[1].record = null;
  r.assets.cases[1].record!.runs.reverse();
  bindingError(r.batch_sha256, r.seal(), "REGISTER_RUNS");
  const pin = r.seal();
  renameSync(join(dir, "assets.json"), join(dir, "hidden-data"));
  symlinkSync(join(dir, "hidden-data"), join(dir, "assets.json"));
  try {
    expect(run(bindMode, r.batch_sha256, pin)).toMatchObject({
      status: 2,
      stdout: "",
      stderr: "Invalid or missing diagnostic review input.\n",
    });
  } finally {
    unlinkSync(join(dir, "assets.json"));
  }
});

it("binding synthetic stays unconfirmed and cannot be relabelled by changing the mode", () => {
  const synthetic = registry(1, true);
  const first = synthetic.seal();
  bindingError(synthetic.batch_sha256, first, "REGISTER_SCOPE");
  const result = synthetic.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: "SYNTHETIC_REGRESSION_ONLY",
    status: "UNCONFIRMED",
    incomplete: true,
    defense_verdict: null,
    cases: [{ status: "UNCONFIRMED", unknown: ["OBSERVATION_HELD"] }],
  });
  synthetic.changes.cases[0].record!.device_sha256 = wrongReference;
  const mismatch = synthetic.check();
  expect(mismatch.status, mismatch.stderr).toBe(1);
  expect(JSON.parse(mismatch.stdout)).toMatchObject({ status: "MISMATCH", incomplete: true });
  const observation = registry();
  expect(
    run("--check-binding-synthetic", observation.batch_sha256, observation.seal()),
  ).toMatchObject({ status: 2, stdout: "" });
});

const scheduleMode = "--run-schedule";
const scheduleOutput = mkdtempSync(join(tmpdir(), "offline-publications-"));
afterAll(() => rmSync(scheduleOutput, { recursive: true, force: true }));
function publicationFolder() {
  return mkdtempSync(join(scheduleOutput, "run-"));
}
function slot(number: number, r: Register, due = 0) {
  const binding_sha256 = r.seal();
  const folder = join(dir, `slot-${String(number).padStart(3, "0")}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  for (const name of [
    "review.json",
    "binding.json",
    "assets.json",
    "changes.json",
    "assets.sig",
    "changes.sig",
    "inbox",
  ])
    cpSync(join(dir, name), join(folder, name), { recursive: true });
  return { due_ms: due, batch_sha256: r.batch_sha256, binding_sha256 };
}
function schedule(jobs: ReturnType<typeof slot>[], synthetic = false) {
  const raw = JSON.stringify({
    kind: "offline_schedule_v1",
    dataset: synthetic ? "SYNTHETIC" : "OBSERVATION",
    jobs,
  });
  write("schedule.json", raw);
  return hash(raw);
}

const alertMode = "--run-alerts";
function relapse(f: Fixture) {
  const trial = f.trials[2];
  write("followup.service.csv", `timestamp_ms,ok,latency_ms\n${trial.window[0] + 4},1,525`);
  trial.sources.service.sha256 = hash(read("followup.service.csv"));
}

it("alerts deduplicate recurrence notifications after a verified schedule replay", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const pin = schedule([slot(1, registry(1, false, relapse))]);
  const prior = run(scheduleMode, pin, output);
  expect(prior.status, prior.stderr).toBe(1);
  const publication = join(output, readdirSync(output)[0]);
  const original = readFileSync(publication);
  const source = JSON.parse(original.toString()).queue.cases[0];
  expect(readdirSync(mailbox)).toEqual([]);
  const first = run(alertMode, pin, output, mailbox);
  expect(first.status, first.stderr).toBe(1);
  const summary = JSON.parse(first.stdout);
  expect(summary).toMatchObject({
    kind: "offline_alert_run_v1",
    jobs: [{ state: "REUSED", queue_status: "RECURRENCE", binding_status: "MATCH" }],
    defense_verdict: null,
  });
  const [name] = readdirSync(mailbox);
  const path = join(mailbox, name);
  const body = readFileSync(path);
  expect(name).toBe(hash(body) + ".json");
  expect(JSON.parse(body.toString())).toEqual({
    kind: "offline_alert_v1",
    dataset: "OBSERVATION",
    scope: "PINNED_RECORDS_ONLY",
    report_sha256: source.report_sha256,
    category: "RECURRENCE",
    metrics: ["latency"],
    reasons: [],
    next_action: "REVIEW_RECURRENCE",
    defense_verdict: null,
  });
  const row = { case_number: 1, alert_id: hash(body), category: "RECURRENCE", state: "PUBLISHED" };
  expect(summary.jobs[0].alerts).toEqual([row]);
  const stat = lstatSync(path);
  expect(stat.mode & 0o777).toBe(0o600);
  const again = run(alertMode, pin, output, mailbox);
  expect(again.status, again.stderr).toBe(1);
  expect(JSON.parse(again.stdout).jobs[0].alerts).toEqual([{ ...row, state: "REUSED" }]);
  expect(readdirSync(mailbox)).toEqual([name]);
  expect(lstatSync(path).ino).toBe(stat.ino);
  expect(readFileSync(publication)).toEqual(original);
});

function cpuChange(f: Fixture, value = 94) {
  const trial = f.trials[2];
  write(
    "followup.resources.csv",
    `timestamp_ms,cpu_pct,memory_pct\n${trial.window[0] + 5},${value},52`,
  );
  trial.sources.resources.sha256 = hash(read("followup.resources.csv"));
}
function mail(mailbox: string) {
  return readdirSync(mailbox)
    .sort()
    .map((name) => {
      const body = readFileSync(join(mailbox, name));
      expect(name).toBe(hash(body) + ".json");
      return JSON.parse(body.toString());
    });
}

it("alerts separate recurrence, additional review, missing evidence and a register mismatch", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry(1, false, (f) => {
    relapse(f);
    cpuChange(f);
  });
  r.assets.cases[0].record!.device_sha256 = wrongReference;
  r.changes.cases[0].record = null;
  const result = run(alertMode, schedule([slot(1, r)]), output, mailbox);
  expect(result.status, result.stderr).toBe(1);
  const summary = JSON.parse(result.stdout);
  expect(summary.incomplete).toBe(true);
  expect(summary.jobs[0].alerts.map((a: { category: string }) => a.category)).toEqual([
    "RECURRENCE",
    "REVIEW",
    "REGISTER_MISMATCH",
    "EVIDENCE_GAP",
  ]);
  const records = mail(mailbox);
  expect(records).toHaveLength(4);
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ category: "RECURRENCE", metrics: ["latency"], reasons: [] }),
      expect.objectContaining({
        category: "REVIEW",
        metrics: ["cpu"],
        next_action: "REVIEW_TREND",
      }),
      expect.objectContaining({
        category: "REGISTER_MISMATCH",
        reasons: ["ASSET_DEVICE"],
        next_action: "CHECK_REGISTERS",
      }),
      expect.objectContaining({
        category: "EVIDENCE_GAP",
        reasons: ["CHANGE_RECORD"],
        next_action: "COLLECT_EVIDENCE",
      }),
    ]),
  );
  for (const term of [
    wrongReference,
    "CHG-72",
    "hidden-1",
    output,
    mailbox,
    "collection.sig",
    "device_sha256",
  ]) {
    expect(result.stdout).not.toContain(term);
    expect(JSON.stringify(records)).not.toContain(term);
  }
});

it("alerts include deterioration inside the allowed band but not a recovered metric", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const job = slot(
    1,
    registry(1, false, (f) => cpuChange(f, 60)),
  );
  const result = run(alertMode, schedule([job]), output, mailbox);
  expect(result.status, result.stderr).toBe(1);
  expect(mail(mailbox)).toMatchObject([
    { category: "REVIEW", metrics: ["cpu"], next_action: "REVIEW_TREND" },
  ]);
});

it("alerts preserve a hold without labelling the raw observations a recurrence", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry(1, false, (f) => {
    relapse(f);
    f.trials[2].sources.events.missed = 1;
  });
  const result = run(alertMode, schedule([slot(1, r)]), output, mailbox);
  expect(result.status, result.stderr).toBe(3);
  expect(mail(mailbox)).toMatchObject([
    {
      category: "EVIDENCE_GAP",
      metrics: [],
      reasons: expect.arrayContaining(["OBSERVATION_HELD", "followup:events:LOSS"]),
    },
  ]);
  expect(JSON.parse(result.stdout).jobs[0]).toMatchObject({
    queue_status: "INCONCLUSIVE",
    incomplete: true,
    exit: 3,
  });
});

it("alerts skip clean repeated returns but report independent disagreements", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry();
  const ok = run(alertMode, schedule([slot(1, r)]), output, mailbox);
  expect(ok.status, ok.stderr).toBe(0);
  expect(JSON.parse(ok.stdout).jobs[0].alerts).toEqual([]);
  expect(readdirSync(mailbox)).toEqual([]);
  r.changes.cases[0].record!.applied_at_ms++;
  const result = run(alertMode, schedule([slot(1, r)]), output, mailbox);
  expect(result.status, result.stderr).toBe(1);
  expect(mail(mailbox)).toMatchObject([
    { category: "REGISTER_MISMATCH", metrics: [], reasons: ["CHANGE_TIME"] },
  ]);
});

it("alerts keep synthetic data separate and cannot elevate a held result", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry(1, true, relapse);
  const pin = schedule([slot(1, r)], true);
  expect(run(alertMode, pin, output, mailbox)).toMatchObject({ status: 2, stdout: "" });
  const result = run("--run-alerts-synthetic", pin, output, mailbox, "1", "2");
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: "SYNTHETIC_REGRESSION_ONLY",
    incomplete: true,
    checks: 1,
  });
  expect(mail(mailbox)).toMatchObject([
    {
      dataset: "SYNTHETIC",
      scope: "SYNTHETIC_REGRESSION_ONLY",
      category: "EVIDENCE_GAP",
      defense_verdict: null,
    },
  ]);
});

it("alerts recover a missing notice without changing an existing event, result or conflict", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry(1, false, relapse);
  r.assets.cases[0].record!.device_sha256 = wrongReference;
  r.changes.cases[0].record = null;
  const pin = schedule([slot(1, r)]);
  const send = () => run(alertMode, pin, output, mailbox, "1", "2");
  const initial = send();
  expect(initial.status, initial.stderr).toBe(1);
  const job = JSON.parse(initial.stdout).jobs[0];
  const [recurrence, mismatch, missing] = job.alerts.map((a: { alert_id: string }) =>
    join(mailbox, a.alert_id + ".json"),
  );
  const preserved = lstatSync(recurrence);
  const resultPath = join(output, job.result_id + ".json");
  const first = lstatSync(resultPath);
  const original = readFileSync(mismatch);
  writeFileSync(mismatch, Buffer.alloc(original.length, 32));
  unlinkSync(missing);
  const failed = send();
  expect(failed.status).toBe(2);
  expect(JSON.parse(failed.stdout)).toMatchObject({
    incomplete: true,
    checks: 1,
    jobs: [
      {
        state: "ALERT_FAILED",
        publication_state: "REUSED",
        attempts: 1,
        exit: 2,
        diagnostic_exit: 1,
        queue_status: "RECURRENCE",
        binding_status: "MISMATCH",
        result_id: job.result_id,
        alerts: [
          { state: "REUSED" },
          { state: "FAILED", reason: "RESULT_CONFLICT" },
          { state: "PUBLISHED" },
        ],
      },
    ],
  });
  expect(readFileSync(mismatch)).toEqual(Buffer.alloc(original.length, 32));
  expect(lstatSync(recurrence).ino).toBe(preserved.ino);
  expect(lstatSync(resultPath).ino).toBe(first.ino);
  writeFileSync(mismatch, original);
  const again = send();
  expect(again.status, again.stderr).toBe(1);
  expect(
    JSON.parse(again.stdout).jobs[0].alerts.every((a: { state: string }) => a.state === "REUSED"),
  ).toBe(true);
  expect(mail(mailbox)).toHaveLength(3);
});

it("alerts separate the two private output trees before writing anything", () => {
  const output = publicationFolder(),
    parent = publicationFolder();
  const nested = mkdtempSync(join(parent, "child-"));
  const pin = schedule([slot(1, registry(1, false, relapse))]);
  for (const [results, alerts] of [
    [output, output],
    [parent, nested],
    [nested, parent],
    [output, dir],
    [output, join(dir, "slot-001")],
    [output, ""],
  ]) {
    const rejected = run(alertMode, pin, results, alerts);
    expect(rejected.status).toBe(2);
    expect(rejected.stdout).toBe("");
  }
  expect(readdirSync(output)).toEqual([]);
  expect(readdirSync(nested)).toEqual([]);
  expect(readdirSync(parent)).toHaveLength(1);
});

it("alerts skip invalid and future slots without suppressing an unrelated warning", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const first = slot(1, registry(2, false, relapse));
  const pending = slot(2, registry(1, false, relapse), 4_000_000_000_000);
  const last = slot(
    3,
    registry(1, false, (f) => cpuChange(f)),
  );
  write("slot-001/inbox/hidden-1/ledger.sig", Buffer.alloc(64));
  const pin = schedule([first, pending, last]);
  const result = run(alertMode, pin, output, mailbox);
  expect(result.status).toBe(2);
  const rows = JSON.parse(result.stdout).jobs;
  expect(rows).toMatchObject([
    { state: "FAILED", reason: "SIGNATURE" },
    { state: "PENDING" },
    { state: "PUBLISHED", alerts: [{ category: "REVIEW" }] },
  ]);
  expect(rows[0].alerts).toBeUndefined();
  expect(rows[1].alerts).toBeUndefined();
  expect(mail(mailbox)).toMatchObject([{ category: "REVIEW" }]);
});

it("alerts reject a changed schedule pin, output collision or forged result before notifying", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const pin = schedule([slot(1, registry(1, false, relapse))]);
  expect(run(alertMode, wrongReference, output, mailbox)).toMatchObject({ status: 2, stdout: "" });
  expect(readdirSync(output)).toHaveLength(0);
  expect(run(scheduleMode, pin, output).status).toBe(1);
  const path = join(output, readdirSync(output)[0]);
  writeFileSync(path, "corrupt");
  const blocked = run(alertMode, pin, output, mailbox);
  expect(blocked.status).toBe(2);
  expect(JSON.parse(blocked.stdout).jobs[0]).toMatchObject({
    state: "FAILED",
    reason: "RESULT_CONFLICT",
  });
  expect(readdirSync(mailbox)).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe("corrupt");
});

it("alerts count distinct events across reordered cases and keep current case numbers", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry(2, false, (f) => {
    if (f.trials[2].window[0] === 140000) relapse(f);
    else cpuChange(f);
  });
  const job1 = slot(1, r);
  const batch_sha256 = manifest(r.assets.cases.map((x) => x.trust_sha256).reverse());
  r.assets.batch_sha256 = r.changes.batch_sha256 = batch_sha256;
  const job2 = slot(2, {
    ...r,
    batch_sha256,
    seal: () => r.seal(assetOwner, changeOwner, { dataset: "OBSERVATION", batch_sha256 }),
  });
  const pin = schedule([job1, job2]);
  const first = run(alertMode, pin, output, mailbox);
  expect(first.status, first.stderr).toBe(1);
  const report = JSON.parse(first.stdout);
  const [original, reordered] = report.jobs;
  expect(original.result_id).not.toBe(reordered.result_id);
  expect(original.alerts).toMatchObject([
    { category: "RECURRENCE", case_number: 1, state: "PUBLISHED" },
    { category: "REVIEW", case_number: 2, state: "PUBLISHED" },
  ]);
  expect(reordered.alerts).toEqual(
    original.alerts.map((a: { case_number: number }) => ({
      ...a,
      case_number: 3 - a.case_number,
      state: "REUSED",
    })),
  );
  expect(readdirSync(mailbox)).toHaveLength(2);
  expect(report.alert_counts).toEqual({ distinct: 2, published: 2, reused: 0, failed: 0 });
  const replay = run(alertMode, pin, output, mailbox);
  expect(JSON.parse(replay.stdout).alert_counts).toEqual({
    distinct: 2,
    published: 0,
    reused: 2,
    failed: 0,
  });
});

it("alerts keep the same incident when a register changes but emit a newly found conflict", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const r = registry(1, false, relapse);
  const old = slot(1, r);
  r.assets.cases[0].record!.path_sha256 = wrongReference;
  const pin = schedule([old, slot(2, r)]);
  const result = run(alertMode, pin, output, mailbox);
  expect(result.status, result.stderr).toBe(1);
  const [first, second] = JSON.parse(result.stdout).jobs;
  expect(second.alerts).toMatchObject([
    { category: "RECURRENCE", alert_id: first.alerts[0].alert_id, state: "REUSED" },
    { category: "REGISTER_MISMATCH", state: "PUBLISHED" },
  ]);
  expect(readdirSync(mailbox)).toHaveLength(2);
});

it("alerts isolate a changed follow-up for the same original change", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const first = slot(1, registry(1, false, relapse));
  const other = slot(
    2,
    registry(1, false, (f) => {
      write("followup.service.csv", "timestamp_ms,ok,latency_ms\n140004,1,535");
      f.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
    }),
  );
  const result = run(alertMode, schedule([first, other]), output, mailbox);
  expect(result.status, result.stderr).toBe(1);
  const records = mail(mailbox);
  expect(records).toHaveLength(2);
  expect(records[0].report_sha256).not.toBe(records[1].report_sha256);
  expect(records.map((r) => r.category)).toEqual(["RECURRENCE", "RECURRENCE"]);
});

it("alerts concurrent writers publish each notice just once", async () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const pin = schedule([slot(1, registry(1, false, relapse))]);
  const once = () =>
    new Promise<{ state: string; alert_id: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, alertMode, pin, output, mailbox],
        { cwd: dir, encoding: "utf8", timeout: 10000 },
        (error, stdout) => {
          if (error?.code !== 1) return reject(error ?? Error("recurrence should be retained"));
          try {
            resolve(JSON.parse(stdout).jobs[0].alerts[0]);
          } catch (e) {
            reject(e);
          }
        },
      );
    });
  const results = await Promise.all([once(), once()]);
  expect(results.map((row) => row.state).sort()).toEqual(["PUBLISHED", "REUSED"]);
  expect(results[0].alert_id).toBe(results[1].alert_id);
  expect(readdirSync(mailbox)).toEqual([results[0].alert_id + ".json"]);
  expect(readdirSync(output)).toHaveLength(1);
}, 15000);

it("alerts never overwrite or follow a linked message, including on retry", () => {
  const output = publicationFolder(),
    mailbox = publicationFolder();
  const pin = schedule([slot(1, registry(1, false, relapse))]);
  const initial = run(alertMode, pin, output, mailbox);
  expect(initial.status, initial.stderr).toBe(1);
  const path = join(mailbox, readdirSync(mailbox)[0]);
  const preserved = join(scheduleOutput, "kept-notice");
  renameSync(path, preserved);
  symlinkSync(preserved, path);
  const before = readFileSync(preserved);
  const result = run(alertMode, pin, output, mailbox, "1", "2");
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    checks: 1,
    incomplete: true,
    alert_counts: { distinct: 1, published: 0, reused: 0, failed: 1 },
  });
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(preserved)).toEqual(before);
});

it("alerts reject public, linked, or omitted mailboxes even with a future slot", () => {
  const output = publicationFolder();
  const mailbox = publicationFolder();
  const pin = schedule([slot(1, registry(), 4_000_000_000_000)]);
  const alias = join(scheduleOutput, "aliased-mailbox");
  symlinkSync(mailbox, alias);
  expect(run(alertMode, pin, output)).toMatchObject({ status: 2, stdout: "" });
  expect(run(alertMode, pin, output, alias)).toMatchObject({ status: 2, stdout: "" });
  chmodSync(mailbox, 0o755);
  expect(run(alertMode, pin, output, mailbox)).toMatchObject({ status: 2, stdout: "" });
  chmodSync(mailbox, 0o700);
  const pending = run(alertMode, pin, output, mailbox);
  expect(pending.status, pending.stderr).toBe(3);
  expect(JSON.parse(pending.stdout)).toMatchObject({
    alert_counts: { distinct: 0, published: 0, reused: 0, failed: 0 },
    jobs: [{ state: "PENDING", attempts: 0 }],
  });
  expect(readdirSync(mailbox)).toEqual([]);
  expect(readdirSync(output)).toEqual([]);
});

it("alerts retain a changed gap reason without repeating the earlier register mismatch", () => {
  const output = publicationFolder();
  const mailbox = publicationFolder();
  const r = registry(1, false, (f) => {
    f.trials[2].sources.events.missed = 1;
  });
  r.assets.cases[0].record!.path_sha256 = wrongReference;
  const first = slot(1, r);
  r.changes.cases[0].record = null;
  const result = run(alertMode, schedule([first, slot(2, r)]), output, mailbox);
  expect(result.status, result.stderr).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.alert_counts).toEqual({ distinct: 3, published: 3, reused: 0, failed: 0 });
  expect(report.jobs[1].alerts).toMatchObject([
    { category: "REGISTER_MISMATCH", state: "REUSED" },
    { category: "EVIDENCE_GAP", state: "PUBLISHED" },
  ]);
  expect(report.jobs[1].alerts[1].alert_id).not.toBe(report.jobs[0].alerts[1].alert_id);
});

it("schedule can resume without duplicate publication and preserves both verified results", () => {
  const output = publicationFolder();
  const r = registry(2);
  const job = slot(1, r);
  const pin = schedule([job]);
  const ingestion = run(intake, r.batch_sha256);
  const binding = run(bindMode, r.batch_sha256, job.binding_sha256);
  expect([ingestion.status, binding.status]).toEqual([0, 0]);
  const first = run(scheduleMode, pin, output);
  expect(first.status, first.stderr).toBe(0);
  const summary = JSON.parse(first.stdout);
  const [name] = readdirSync(output);
  expect(name).toMatch(/^[0-9a-f]{64}\.json$/);
  const path = join(output, name);
  const stat = lstatSync(path);
  expect(stat.mode & 0o777).toBe(0o600);
  const body = readFileSync(path);
  expect(JSON.parse(body.toString())).toEqual({
    kind: "offline_publication_v1",
    queue: JSON.parse(ingestion.stdout),
    binding: JSON.parse(binding.stdout),
    defense_verdict: null,
  });
  expect(summary).toMatchObject({
    kind: "offline_schedule_run_v1",
    dataset: "OBSERVATION",
    schedule_sha256: pin,
    jobs: [
      {
        number: 1,
        state: "PUBLISHED",
        result_id: name.slice(0, -5),
        result_sha256: hash(body),
        queue_sha256: hash(ingestion.stdout),
        binding_status: "MATCH",
        exit: 0,
      },
    ],
    defense_verdict: null,
  });
  const replay = run(scheduleMode, pin, output);
  expect(replay.status, replay.stderr).toBe(0);
  expect(JSON.parse(replay.stdout).jobs[0]).toEqual({ ...summary.jobs[0], state: "REUSED" });
  expect(readdirSync(output)).toEqual([name]);
  expect(lstatSync(path).ino).toBe(stat.ino);
  expect(readFileSync(path).equals(body)).toBe(true);
});

const scheduleDemo = "--run-schedule-synthetic";
const future = 4_000_000_000_000;
function scheduleError(pin: string, output: string, code: string, ...args: string[]) {
  const result = run(scheduleMode, pin, output, ...args);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(`Provenance rejected: ${code}.\n`);
}

it("schedule enforces complete authorization before publishing even its first job", () => {
  const output = publicationFolder();
  const job = slot(1, registry());
  const pin = schedule([job]);
  scheduleError(hash("unapproved schedule"), output, "SCHEDULE_PIN");
  expect(run(scheduleDemo, pin, output)).toMatchObject({ status: 2, stdout: "" });
  scheduleError(schedule([]), output, "SCHEDULE_SIZE");
  scheduleError(schedule(Array(17).fill(job)), output, "SCHEDULE_SIZE");
  scheduleError(schedule([job, { ...job, due_ms: future }]), output, "SCHEDULE_DUPLICATE");
  scheduleError(schedule([job, { ...job, due_ms: -1 }]), output, "SCHEMA");
  const extra = { ...job, folder: "private" };
  scheduleError(schedule([job, extra]), output, "SCHEMA");
  expect(readdirSync(output)).toEqual([]);
});

it("schedule waits for future jobs without opening their inputs or pretending success", () => {
  const output = publicationFolder();
  const job = slot(1, registry(), future);
  rmSync(join(dir, "slot-001"), { recursive: true });
  const result = run(scheduleMode, schedule([job]), output);
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    incomplete: true,
    jobs: [{ number: 1, state: "PENDING", due_ms: future, exit: 3 }],
  });
  expect(readdirSync(output)).toEqual([]);
});

it("schedule publishes a held synthetic result and retains a higher priority mismatch", () => {
  const output = publicationFolder();
  const a = slot(1, registry(1, true));
  const b = registry(2, true);
  b.assets.cases[0].record!.path_sha256 = wrongReference;
  const pin = schedule([a, slot(2, b)], true);
  scheduleError(pin, output, "SCHEDULE_SCOPE");
  const result = run(scheduleDemo, pin, output);
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: "SYNTHETIC_REGRESSION_ONLY",
    incomplete: true,
    jobs: [
      { state: "PUBLISHED", binding_status: "UNCONFIRMED", exit: 3 },
      { state: "PUBLISHED", binding_status: "MISMATCH", exit: 1 },
    ],
    defense_verdict: null,
  });
  expect(readdirSync(output)).toHaveLength(2);
});

it("schedule isolates a failed slot, rechecks source bytes, and recovers only the missing result", () => {
  const output = publicationFolder();
  const first = slot(1, registry());
  const second = slot(2, registry(2));
  const pin = schedule([first, second]);
  const file = "slot-001/inbox/hidden-1/ledger.sig";
  const original = read(file);
  write(file, Buffer.alloc(64));
  const failure = run(scheduleMode, pin, output);
  expect(failure.status).toBe(2);
  expect(JSON.parse(failure.stdout)).toMatchObject({
    incomplete: true,
    jobs: [
      { state: "FAILED", reason: "SIGNATURE", exit: 2 },
      { state: "PUBLISHED", exit: 0 },
    ],
  });
  expect(readdirSync(output)).toHaveLength(1);
  write(file, original);
  const recovery = run(scheduleMode, pin, output);
  expect(recovery.status, recovery.stderr).toBe(0);
  expect(JSON.parse(recovery.stdout).jobs.map((j: { state: string }) => j.state)).toEqual([
    "PUBLISHED",
    "REUSED",
  ]);
  expect(readdirSync(output)).toHaveLength(2);
  write(file, Buffer.alloc(64));
  const corrupt = run(scheduleMode, pin, output);
  expect(corrupt.status).toBe(2);
  expect(JSON.parse(corrupt.stdout).jobs[0]).toEqual({
    number: 1,
    due_ms: 0,
    attempts: 1,
    state: "FAILED",
    reason: "SIGNATURE",
    exit: 2,
  });
  expect(readdirSync(output)).toHaveLength(2);
});

it("schedule refuses output aliases, public directories and symlinked slots", () => {
  const output = publicationFolder();
  const job = slot(1, registry());
  const pin = schedule([job]);
  scheduleError(pin, dir, "OUTPUT_DIR");
  scheduleError(pin, join(dir, "slot-001"), "OUTPUT_DIR");
  scheduleError(pin, "relative", "OUTPUT_DIR");
  chmodSync(output, 0o755);
  scheduleError(pin, output, "OUTPUT_DIR");
  chmodSync(output, 0o700);
  const link = join(scheduleOutput, "link");
  symlinkSync(output, link);
  scheduleError(pin, link, "OUTPUT_DIR");
  const source = join(dir, "slot-001");
  renameSync(source, join(dir, "untrusted-slot"));
  symlinkSync(join(dir, "untrusted-slot"), source);
  const result = run(scheduleMode, pin, output);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).jobs[0]).toMatchObject({
    state: "FAILED",
    reason: "SCHEDULE_ENTRY",
  });
  expect(readdirSync(output)).toEqual([]);
});

it("schedule preserves conflicting or permissive files and refuses to follow result links", () => {
  const output = publicationFolder();
  const pin = schedule([slot(1, registry())]);
  const initial = run(scheduleMode, pin, output);
  expect(initial.status, initial.stderr).toBe(0);
  const existing = join(output, readdirSync(output)[0]);
  const reject = () => {
    const result = run(scheduleMode, pin, output);
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).jobs[0]).toMatchObject({
      state: "FAILED",
      reason: "RESULT_CONFLICT",
    });
  };
  chmodSync(existing, 0o644);
  reject();
  chmodSync(existing, 0o600);
  writeFileSync(existing, "preserve this");
  reject();
  expect(readFileSync(existing, "utf8")).toBe("preserve this");
  renameSync(existing, join(output, "other"));
  symlinkSync(join(output, "other"), existing);
  reject();
  expect(lstatSync(existing).isSymbolicLink()).toBe(true);
  expect(readdirSync(output)).toHaveLength(2);
});

it("schedule checks delayed slots at a bounded interval and reports the actual checks", () => {
  const output = publicationFolder();
  const first = slot(1, registry());
  const second = slot(2, registry(2));
  const cutoff = Date.now() + 800;
  const pin = schedule([first, { ...second, due_ms: cutoff }]);
  const result = run(scheduleMode, pin, output, "1", "2");
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  // A slow process start may make both jobs eligible on the first tick.
  expect(report.checks).toBe(report.started_at_ms < cutoff ? 2 : 1);
  expect(report.checked_at_ms).toBeGreaterThanOrEqual(report.started_at_ms);
  expect(report.checked_at_ms).toBeGreaterThanOrEqual(cutoff);
  expect(report.jobs.map((j: { state: string }) => j.state)).toEqual(["PUBLISHED", "PUBLISHED"]);
  expect(readdirSync(output)).toHaveLength(2);
}, 15000);

it("schedule bounds polls, retries only pending work and leaves future data untouched", () => {
  const output = publicationFolder();
  const pin = schedule([slot(1, registry(), future)]);
  for (const args of [
    ["1"],
    ["0", "1"],
    ["2.5", "1"],
    ["1", "0"],
    ["1", "61"],
    ["3601", "2"],
    ["1", "1", "extra"],
  ])
    scheduleError(pin, output, "SCHEDULE_ARGS", ...args);
  const result = run(scheduleMode, pin, output, "1", "2");
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    checks: 2,
    jobs: [{ state: "PENDING", attempts: 0 }],
  });
  expect(readdirSync(output)).toHaveLength(0);
}, 15000);

it("schedule keeps a stable publication ID after a new due time and intervening orphan file", () => {
  const output = publicationFolder();
  const job = slot(1, registry());
  const orphan = join(output, ".pending-aborted");
  writeFileSync(orphan, "interrupted");
  const a = run(scheduleMode, schedule([job]), output);
  const b = run(scheduleMode, schedule([{ ...job, due_ms: 1 }]), output);
  expect([a.status, b.status]).toEqual([0, 0]);
  expect(JSON.parse(b.stdout).jobs[0]).toMatchObject({
    result_id: JSON.parse(a.stdout).jobs[0].result_id,
    state: "REUSED",
    attempts: 1,
  });
  expect(readFileSync(orphan, "utf8")).toBe("interrupted");
  expect(readdirSync(output)).toHaveLength(2);
});

it("schedule concurrent invocations publish a single complete file and one reuse", async () => {
  const output = publicationFolder();
  const pin = schedule([slot(1, registry())]);
  const once = () =>
    new Promise<{ state: string; result_sha256: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, scheduleMode, pin, output],
        { cwd: dir, encoding: "utf8", timeout: 10000 },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            resolve(JSON.parse(stdout).jobs[0]);
          } catch (e) {
            reject(e);
          }
        },
      );
    });
  const results = await Promise.all([once(), once()]);
  expect(results.map((row) => row.state).sort()).toEqual(["PUBLISHED", "REUSED"]);
  const names = readdirSync(output);
  expect(names).toHaveLength(1);
  expect(
    results.every((row) => row.result_sha256 === hash(readFileSync(join(output, names[0])))),
  ).toBe(true);
}, 15000);

it("schedule retries an absent slot but never retries invalid signatures inside a run", () => {
  const output = publicationFolder();
  const first = slot(1, registry());
  const second = slot(2, registry(2));
  const pin = schedule([first, second]);
  rmSync(join(dir, "slot-001"), { recursive: true });
  write("slot-002/assets.sig", Buffer.alloc(64));
  const result = run(scheduleMode, pin, output, "1", "2");
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    checks: 2,
    incomplete: true,
    jobs: [
      { state: "FAILED", attempts: 2, reason: "INPUT_UNAVAILABLE" },
      { state: "FAILED", attempts: 1, reason: "SIGNATURE" },
    ],
  });
  expect(readdirSync(output)).toHaveLength(0);
}, 15000);

it("schedule does not resubmit a completed warning while awaiting another slot", () => {
  const output = publicationFolder();
  const warning = registry();
  warning.changes.cases[0].record!.device_sha256 = wrongReference;
  const pin = schedule([slot(1, warning), slot(2, registry(2), future)]);
  const result = run(scheduleMode, pin, output, "1", "2");
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    checks: 2,
    incomplete: true,
    jobs: [
      { state: "PUBLISHED", attempts: 1, binding_status: "MISMATCH" },
      { state: "PENDING", attempts: 0 },
    ],
  });
  expect(result.stdout).not.toContain(output);
  expect(result.stdout).not.toContain(wrongReference);
  expect(readdirSync(output)).toHaveLength(1);
}, 15000);

it("schedule rejects an input/output tree overlap even when directories are private", () => {
  const output = publicationFolder();
  const pin = schedule([slot(1, registry())]);
  const inside = mkdtempSync(join(dir, "local-output-"));
  scheduleError(pin, inside, "OUTPUT_DIR");
  scheduleError(pin, `${output}/../${output.split("/").at(-1)}`, "OUTPUT_DIR");
  expect(readdirSync(inside)).toHaveLength(0);
  expect(readdirSync(output)).toHaveLength(0);
});

it("schedule treats an incomplete delivered slot as invalid, not as a future arrival", () => {
  const output = publicationFolder();
  const pin = schedule([slot(1, registry())]);
  unlinkSync(join(dir, "slot-001", "changes.sig"));
  const result = run(scheduleMode, pin, output, "1", "2");
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    checks: 1,
    jobs: [{ state: "FAILED", attempts: 1, reason: "INVALID_INPUT" }],
  });
  expect(readdirSync(output)).toHaveLength(0);
});

it("schedule rejects a link replacing the input inbox in a nested slot", () => {
  const output = publicationFolder();
  const pin = schedule([slot(1, registry())]);
  const path = join(dir, "slot-001", "inbox");
  renameSync(path, path + "-moved");
  symlinkSync(path + "-moved", path);
  const result = run(scheduleMode, pin, output);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).jobs[0]).toMatchObject({ state: "FAILED", reason: "INBOX_ENTRY" });
  expect(readdirSync(output)).toHaveLength(0);
});

it("intake matches pinned order without renaming folders or reading numbered cases", () => {
  freshInbox();
  const first = fixture().stage("case-001");
  const second = fixture(1).stage("case-002");
  const pin = manifest([first, second]);
  const expected = run(batch, pin);
  expect(expected.status, expected.stderr).toBe(0);
  renameSync(join(dir, "case-002"), join(inbox, "A-비공개"));
  renameSync(join(dir, "case-001"), join(inbox, "Z-비공개"));
  const actual = run(intake, pin);
  expect(actual.status, actual.stderr).toBe(0);
  expect(actual.stdout).toBe(expected.stdout);
  expect(actual.stdout).not.toContain("비공개");
  expect(run(intake, pin).stdout).toBe(expected.stdout);
  expect(hash(read("inbox/Z-비공개/trust.json"))).toBe(first);
  expect(hash(read("inbox/A-비공개/trust.json"))).toBe(second);
});

function rejectsIntake(pin: string, reason: string) {
  const result = run(intake, pin);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(`Provenance rejected: ${reason}.\n`);
}

it("intake rejects unlisted cases even when the numbered queue would succeed", () => {
  freshInbox();
  const pin = manifest([fixture().stage("inbox/approved")]);
  fixture(1).stage("inbox/private-extra");
  rejectsIntake(pin, "INBOX_EXTRA");
});

it("intake rejects duplicate exports instead of selecting the first or last", () => {
  freshInbox();
  const pin = manifest([fixture().stage("inbox/copy-a")]);
  cpSync(join(inbox, "copy-a"), join(inbox, "copy-b"), { recursive: true });
  rejectsIntake(pin, "INBOX_DUPLICATE");
});

it("intake rejects over sixteen folders before opening their payloads", () => {
  freshInbox();
  const pins: string[] = [];
  for (let i = 0; i < 17; i++) {
    mkdirSync(join(inbox, String(i)));
    write(`inbox/${i}/trust.json`, String(i));
    pins.push(hash(String(i)));
  }
  rejectsIntake(manifest(pins.slice(0, 16)), "INBOX_LIMIT");
});

it("intake rejects a directory name that cannot round-trip through UTF-8", () => {
  freshInbox();
  const pin = manifest([fixture().stage("inbox/invalid")]);
  renameSync(join(inbox, "invalid"), Buffer.concat([Buffer.from(inbox + "/"), Buffer.from([255])]));
  rejectsIntake(pin, "INBOX_ENTRY");
});

it("intake rejects missing exports without falling back to numbered folders", () => {
  freshInbox();
  const first = fixture().stage("case-001");
  const pin = manifest([first]);
  rejectsIntake(pin, "INBOX_MISSING");
  cpSync(join(dir, "case-001"), join(inbox, "first"), { recursive: true });
  rejectsIntake(manifest([first, fixture(1).stage("case-002")]), "INBOX_MISSING");
});

it("intake rejects a missing trust file as an incomplete delivery, not an empty inbox", () => {
  freshInbox();
  const pin = manifest([fixture().stage("inbox/private")]);
  unlinkSync(join(inbox, "private/trust.json"));
  rejectsIntake(pin, "INBOX_ENTRY");
});

it("intake rejects links at every boundary and checks the external pin before discovery", () => {
  freshInbox();
  const pin = manifest([fixture().stage("case-001")]);
  symlinkSync(join(dir, "case-001"), join(inbox, "private"));
  rejectsIntake(hash("not authorized"), "BATCH_PIN");
  rejectsIntake(pin, "INBOX_ENTRY");
  freshInbox();
  mkdirSync(join(inbox, "private"));
  symlinkSync(join(dir, "case-001/trust.json"), join(inbox, "private/trust.json"));
  rejectsIntake(pin, "INBOX_ENTRY");
  freshInbox();
  cpSync(join(dir, "case-001"), join(inbox, "private"), { recursive: true });
  unlinkSync(join(inbox, "private/change.json"));
  symlinkSync(join(dir, "case-001/change.json"), join(inbox, "private/change.json"));
  expect(run(intake, pin)).toMatchObject({
    status: 2,
    stdout: "",
    stderr: "Invalid or missing diagnostic review input.\n",
  });
  rmSync(inbox, { recursive: true });
  symlinkSync(dir, inbox, "dir");
  try {
    rejectsIntake(pin, "INBOX_ENTRY");
  } finally {
    unlinkSync(inbox);
  }
});

it("intake rejects a late invalid signature, source replacement and reused run without partial output", () => {
  freshInbox();
  const a = fixture();
  const first = a.stage("inbox/first");
  const b = fixture(1);
  const pin = manifest([first, b.stage("inbox/last")]);
  write("inbox/last/collection.sig", Buffer.alloc(64));
  rejectsIntake(pin, "SIGNATURE");
  b.stage("inbox/last");
  write("inbox/last/followup.service.csv", "timestamp_ms,ok,latency_ms\n141004,1,525");
  rejectsIntake(pin, "SOURCE_DIGEST");
  b.trials[1].run_sha256 = b.trust.runs[1].run_sha256 = a.trials[0].run_sha256;
  b.trials[1].clock_proof_sha256 = calibration("after", b.trials[1].run_sha256, 0);
  rejectsIntake(manifest([first, b.stage("inbox/last")]), "REUSED_RUN");
});

it("intake isolates synthetic deliveries and never grants them recovery credit", () => {
  freshInbox();
  const f = fixture();
  f.collection.dataset = f.trust.dataset = "SYNTHETIC";
  const first = f.stage("inbox/연습용");
  const pin = manifest([first], "SYNTHETIC");
  rejectsIntake(pin, "DATASET");
  const result = run("--ingest-synthetic", pin);
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: "SYNTHETIC_REGRESSION_ONLY",
    status: "INCONCLUSIVE",
    incomplete: true,
    defense_verdict: null,
    cases: [{ change: { result: null }, blockers: ["PROVENANCE", "SYNTHETIC"] }],
  });
  rejectsIntake(manifest([first]), "DATASET");
  const mixed = manifest([first, fixture(1).stage("inbox/other")], "SYNTHETIC");
  expect(run("--ingest-synthetic", mixed)).toMatchObject({ status: 2, stdout: "" });
});

it("intake retains held cases alongside recurrence without weakening the queue exit code", () => {
  freshInbox();
  const loss = fixture();
  loss.trials[1].sources.events.missed = 1;
  const held = loss.stage("inbox/hold");
  const one = run(intake, manifest([held]));
  expect(one.status, one.stderr).toBe(3);
  expect(JSON.parse(one.stdout).cases[0].change.result).toBeNull();
  const later = fixture(1);
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n141004,1,525");
  later.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  const result = run(intake, manifest([held, later.stage("inbox/new")]));
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "RECURRENCE",
    counts: { total: 2, recurrence: 1, inconclusive: 1 },
    incomplete: true,
    review_order: [2, 1],
    defense_verdict: null,
  });
});

it("reviews signed changes without labels and binds the exact standalone report", () => {
  const f = fixture();
  const trust = f.stage("case-001");
  const single = run(mode, trust);
  expect(single.status).toBe(0);
  const pin = manifest([trust]);
  const result = run(batch, pin);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    kind: "offline_review_queue_v1",
    scope: "OBSERVATIONS_ONLY",
    dataset: "OBSERVATION",
    batch_sha256: pin,
    status: "REPEATED_RETURN",
    incomplete: false,
    defense_verdict: null,
    counts: { total: 1, repeated_return: 1, recurrence: 0, review: 0, inconclusive: 0 },
    review_order: [1],
    cases: [
      {
        number: 1,
        trust_sha256: trust,
        policy_sha256: f.trust.policy_sha256,
        report_sha256: hash(single.stdout),
        status: "REPEATED_RETURN",
        change: {
          metric: "latency",
          values: [650, 300, 290],
          unit: "ms",
          result: "REPEATED_RETURN",
        },
        next_action: "MONITOR",
        blockers: [],
        findings: [
          {
            phase: "before",
            metric: "latency",
            value: 650,
            action: "TRACE_LATENCY",
            target: { max: 500, unit: "ms" },
            sources: { service: hash(read("before.service.csv")) },
          },
        ],
      },
    ],
  });
  for (const text of [target.device_sha256, f.trust.collector_spki, "CHG-72", "Local", dir])
    expect(result.stdout).not.toContain(text);
  expect(run(batch, pin).stdout).toBe(result.stdout);
});

it("orders recurring service failures before side effects, holds and repeated returns", () => {
  const restored = fixture().stage("case-001");
  const loss = fixture(1);
  loss.trials[1].sources.events.missed = 1;
  const held = loss.stage("case-002");
  const cpu = fixture(2, "Other");
  write("followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n142005,94,52");
  cpu.trials[2].sources.resources.sha256 = hash(read("followup.resources.csv"));
  const worse = cpu.stage("case-003");
  const latency = fixture(3);
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n143004,1,525");
  latency.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  const again = latency.stage("case-004");
  const pin = manifest([restored, held, worse, again]);
  const result = run(batch, pin);
  expect(result.status, result.stderr).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    status: "RECURRENCE",
    incomplete: true,
    counts: { total: 4, repeated_return: 1, recurrence: 1, review: 1, inconclusive: 1 },
    review_order: [4, 3, 2, 1],
  });
  expect(report.cases[1]).toMatchObject({
    number: 2,
    status: "INCONCLUSIVE",
    issues: [],
    change: { result: null },
    blockers: ["PROVENANCE", "after:events:LOSS"],
    next_action: "COLLECT_EVIDENCE",
  });
  expect(report.cases[2]).toMatchObject({
    number: 3,
    status: "REVIEW",
    change: { result: "REPEATED_RETURN" },
    policy_sha256: cpu.trust.policy_sha256,
    worsened: ["cpu"],
    next_action: "REVIEW_TREND",
  });
  expect(report.cases[3]).toMatchObject({
    number: 4,
    status: "RECURRENCE",
    change: { result: "RECURRENCE" },
    next_action: "REVIEW_RECURRENCE",
  });
  expect(report.cases[3].findings[1]).toMatchObject({
    phase: "followup",
    value: 525,
    priority: "HIGH",
    action: "TRACE_LATENCY",
    sources: { service: latency.trials[2].sources.service.sha256 },
  });
  expect(run(batch, manifest([restored, held])).status).toBe(3);
  expect(run(batch, manifest([restored, held, worse])).status).toBe(1);
});

function batchError(pin: string, reason?: string) {
  const result = run(batch, pin);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain(dir);
  if (reason) expect(result.stderr).toBe(`Provenance rejected: ${reason}.\n`);
}

it("rejects batch reuse of an earlier raw source even under independent run identities", () => {
  const a = fixture();
  const first = a.stage("case-001");
  const b = fixture(1);
  write("after.service.csv", read("case-001/after.service.csv"));
  b.trials[1].sources.service.sha256 = a.trials[1].sources.service.sha256;
  const second = b.stage("case-002");
  expect(run(mode, second).status).toBe(3);
  batchError(manifest([first, second]), "REUSED_OBSERVATION");
});

it("checks batch pins, exact schema and case count before opening a case", () => {
  const pin = hash("missing");
  batchError(manifest([pin, pin]), "DUPLICATE_CASE");
  batchError(manifest([]), "COHORT_SIZE");
  batchError(manifest(Array(17).fill(pin)), "COHORT_SIZE");
  batchError(manifest([pin, "../case-001"]), "SCHEMA");
  const good = manifest([pin]);
  write("review.json", Buffer.concat([read("review.json"), Buffer.from("\n")]));
  batchError(good, "BATCH_PIN");
  const extra = JSON.stringify({ ...JSON.parse(read("review.json").toString()), path: "case-001" });
  write("review.json", extra);
  batchError(hash(extra), "SCHEMA");
  const duplicate = extra.replace('"path":"case-001"', '"dataset":"OBSERVATION"');
  write("review.json", duplicate);
  batchError(hash(duplicate));
  const oversized = Buffer.alloc(2049, 32);
  write("review.json", oversized);
  batchError(hash(oversized));
});

it("never emits a partial queue for a late invalid signature, case link or duplicate Run", () => {
  const a = fixture();
  const first = a.stage("case-001");
  const b = fixture(1);
  const second = b.stage("case-002");
  const pin = manifest([first, second]);
  expect(run(batch, pin).status).toBe(0);
  batchError(manifest([second, first]), "TRUST_PIN");
  manifest([first, second]);
  const folder = join(dir, "case-002");
  const saved = join(dir, "real-second");
  renameSync(folder, saved);
  try {
    symlinkSync(saved, folder, "dir");
    batchError(pin);
  } finally {
    unlinkSync(folder);
    renameSync(saved, folder);
  }
  write("case-002/collection.sig", Buffer.alloc(64));
  batchError(pin, "SIGNATURE");
  b.trials[1].run_sha256 = b.trust.runs[1].run_sha256 = a.trials[0].run_sha256;
  b.trials[1].clock_proof_sha256 = calibration("after", b.trials[1].run_sha256, 0);
  batchError(manifest([first, b.stage("case-002")]), "REUSED_RUN");
});

it("keeps a signed synthetic batch separate and never grants it recovery credit", () => {
  const f = fixture();
  f.collection.dataset = f.trust.dataset = "SYNTHETIC";
  const first = f.stage("case-001");
  batchError(manifest([first]), "DATASET");
  const pin = manifest([first], "SYNTHETIC");
  batchError(pin, "DATASET");
  const demo = run("--review-synthetic", pin);
  expect(demo.status, demo.stderr).toBe(3);
  expect(JSON.parse(demo.stdout)).toMatchObject({
    dataset: "SYNTHETIC",
    scope: "SYNTHETIC_REGRESSION_ONLY",
    incomplete: true,
    status: "INCONCLUSIVE",
    counts: { inconclusive: 1, repeated_return: 0 },
    cases: [{ change: { result: null }, blockers: ["PROVENANCE", "SYNTHETIC"] }],
  });
  const mixed = manifest([first, fixture(1).stage("case-002")], "SYNTHETIC");
  expect(run("--review-synthetic", mixed)).toMatchObject({ status: 2, stdout: "" });
});

it("explains an in-band deterioration with the affected phase and evidence", () => {
  const f = fixture();
  write("followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n140005,45,52");
  const source = hash(read("followup.resources.csv"));
  f.trials[2].sources.resources.sha256 = source;
  const result = run(batch, manifest([f.stage("case-001")]));
  expect(result.status).toBe(1);
  const item = JSON.parse(result.stdout).cases[0];
  expect(item.status).toBe("REVIEW");
  expect(item.deteriorations).toEqual([
    {
      phase: "followup",
      metric: "cpu",
      from: 4200,
      to: 4500,
      target: { min: 0, max: 8500, unit: "bp" },
      previous_sources: { resources: f.trials[1].sources.resources.sha256 },
      sources: { resources: source },
      action: "REVIEW_CPU",
    },
  ]);
});

it("puts current service impact first within the same review category, then keeps input order", () => {
  const slow = fixture();
  write("followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n140005,91,52");
  slow.trials[2].sources.resources.sha256 = hash(read("followup.resources.csv"));
  const pins = [slow.stage("case-001")];
  for (const offset of [1, 2]) {
    const issue = fixture(offset);
    for (const t of issue.trials.slice(1)) {
      const name = `${t.phase}.service.csv`;
      write(name, `timestamp_ms,ok,latency_ms\n${t.window[0] + 4},1,600`);
      t.sources.service.sha256 = hash(read(name));
    }
    pins.push(issue.stage(`case-00${offset + 1}`));
  }
  const result = run(batch, manifest(pins));
  expect(result.status).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report.counts.review).toBe(3);
  expect(report.review_order).toEqual([2, 3, 1]);
  expect(report.cases.map((c: { number: number }) => c.number)).toEqual([1, 2, 3]);
  expect(report.cases[0].deteriorations[0]).toMatchObject({
    previous_sources: { resources: slow.trials[1].sources.resources.sha256 },
    target: { min: 0, max: 8500, unit: "bp" },
  });
});

it("withholds a changed sample cadence despite complete attestations", () => {
  const f = fixture();
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n140006,1,290");
  f.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  const result = run(batch, manifest([f.stage("case-001")]));
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout).cases[0]).toMatchObject({
    status: "INCONCLUSIVE",
    blockers: ["SAMPLE_TIMES"],
    change: { result: null },
    provenance_status: "ATTESTATIONS_MATCHED",
    deteriorations: [],
  });
});

// The reviewer signs an acknowledgement, never a replacement diagnosis.
const reviewer = generateKeyPairSync("ed25519");
const checkReview = "--check-review";
function reviewedQueue(pins: string[], synthetic = false) {
  const dataset = synthetic ? "SYNTHETIC" : "OBSERVATION";
  const list = manifest(pins, dataset);
  const original = run(synthetic ? "--review-synthetic" : batch, list);
  const queue = JSON.parse(original.stdout);
  const entries = pins.map((_, i) => ({
    number: i + 1,
    report_sha256: queue.cases[i].report_sha256 as string,
    action: queue.cases[i].next_action as string,
    reference_sha256: hash(`independent-review-note-${i}`),
    reviewed_at_ms: 160000 + i,
  }));
  const decisions = {
    kind: "offline_review_decisions_v1",
    dataset,
    queue_sha256: hash(original.stdout),
    entries,
  };
  function seal(key = reviewer, asOf = 170000) {
    const decisions_sha256 = receipt("decisions", decisions, key.privateKey);
    const raw = JSON.stringify({
      kind: "offline_review_signoff_v1",
      dataset,
      reviewer_spki: spki(key.publicKey),
      as_of_ms: asOf,
      decisions_sha256,
    });
    write("signoff.json", raw);
    return hash(raw);
  }
  return { list, queue, decisions, entries, seal };
}

it("links a signed review to the re-evaluated queue and individual reports", () => {
  const first = fixture().stage("case-001");
  const second = fixture(1).stage("case-002");
  const f = reviewedQueue([first, second]);
  const pin = f.seal();
  const result = run(checkReview, f.list, pin);
  expect(result.status, result.stderr).toBe(0);
  const review = JSON.parse(result.stdout);
  expect(review).toMatchObject({
    kind: "offline_review_record_v1",
    signoff_sha256: pin,
    decisions_sha256: hash(read("decisions.json")),
    reviewer_sha256: hash(Buffer.from(spki(reviewer.publicKey), "base64")),
    queue_sha256: f.decisions.queue_sha256,
    reviewed: 2,
    pending: [],
    complete: true,
    as_of_ms: 170000,
    entries: f.entries,
    defense_verdict: null,
  });
  expect(review.queue).toEqual(f.queue);
  expect(result.stdout).not.toContain(spki(reviewer.publicKey));
  expect(result.stdout).not.toContain("CHG-72");
  expect(run(checkReview, f.list, pin).stdout).toBe(result.stdout);
});

it("keeps unreviewed cases in diagnostic order and refuses to close on an empty list", () => {
  const f = reviewedQueue([fixture().stage("case-001"), fixture(1).stage("case-002")]);
  f.entries.splice(0, 1);
  const result = run(checkReview, f.list, f.seal());
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    reviewed: 1,
    pending: [1],
    complete: false,
    entries: [{ number: 2 }],
    queue: { status: "REPEATED_RETURN", incomplete: false },
  });
  f.entries.pop();
  const empty = run(checkReview, f.list, f.seal());
  expect(empty.status).toBe(3);
  expect(JSON.parse(empty.stdout)).toMatchObject({ reviewed: 0, pending: [1, 2], complete: false });
});

it("keeps recurrence and uncertainty open despite signed acknowledgement", () => {
  const good = fixture().stage("case-001");
  const loss = fixture(1);
  loss.trials[1].sources.service.missed = 1;
  const held = loss.stage("case-002");
  const again = fixture(2);
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n142004,1,525");
  again.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  const f = reviewedQueue([good, held, again.stage("case-003")]);
  const complete = run(checkReview, f.list, f.seal());
  expect(complete.status).toBe(1);
  expect(JSON.parse(complete.stdout)).toMatchObject({
    complete: true,
    reviewed: 3,
    pending: [],
    queue: { status: "RECURRENCE", incomplete: true, review_order: [3, 2, 1] },
  });
  f.entries.splice(1);
  const partial = run(checkReview, f.list, f.seal());
  expect(partial.status).toBe(1);
  expect(JSON.parse(partial.stdout)).toMatchObject({ complete: false, pending: [3, 2] });
  const h = reviewedQueue([good, held]);
  const both = run(checkReview, h.list, h.seal());
  expect(both.status).toBe(3);
  expect(JSON.parse(both.stdout).queue.cases[1].change.result).toBeNull();
});

it("allows escalation but never a manual success, including after a measured recovery", () => {
  const f = reviewedQueue([fixture().stage("case-001")]);
  f.entries[0].action = "ESCALATE";
  const result = run(checkReview, f.list, f.seal());
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    complete: true,
    escalated: [1],
    queue: { status: "REPEATED_RETURN", defense_verdict: null },
    entries: [{ number: 1, action: "ESCALATE" }],
  });
  f.entries[0].action = "APPROVE";
  expect(run(checkReview, f.list, f.seal())).toMatchObject({ status: 2, stdout: "" });
});

function rejectReview(list: string, pin: string, reason?: string) {
  const result = run(checkReview, list, pin);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain(dir);
  if (reason) expect(result.stderr).toBe(`Provenance rejected: ${reason}.\n`);
}

it("rejects decisions predating even the last case in the signed queue", () => {
  const a = fixture().stage("case-001");
  const b = fixture(2);
  const last = b.ledger.coverage[1];
  const f = reviewedQueue([a, b.stage("case-002")]);
  f.entries.pop();
  f.entries[0].reviewed_at_ms = last;
  rejectReview(f.list, f.seal(), "REVIEW_TIME");
  f.entries[0].reviewed_at_ms = last + 1;
  expect(run(checkReview, f.list, f.seal(reviewer, last + 1)).status).toBe(3);
  f.entries.pop();
  rejectReview(f.list, f.seal(reviewer, last), "REVIEW_TIME");
});

it("checks review time against collection coverage with clock uncertainty", () => {
  const a = fixture();
  const last = a.trials[2];
  last.clock_error_ms = 1;
  last.clock_proof_sha256 = calibration("followup", last.run_sha256, 1);
  last.sources.events.coverage[1] = 145000;
  const f = reviewedQueue([a.stage("case-001")]);
  f.entries[0].reviewed_at_ms = 145001;
  rejectReview(f.list, f.seal(), "REVIEW_TIME");
  f.entries[0].reviewed_at_ms++;
  expect(run(checkReview, f.list, f.seal()).status).toBe(3);
});

it("checks decision signatures, queue bytes, signer separation and the actual raw files", () => {
  const f = reviewedQueue([fixture().stage("case-001"), fixture(1).stage("case-002")]);
  const pin = f.seal();
  rejectReview(f.list, hash("wrong anchor"), "SIGNOFF_PIN");
  rejectReview(hash("wrong list"), pin, "BATCH_PIN");
  write("decisions.sig", Buffer.alloc(64));
  rejectReview(f.list, pin, "SIGNATURE");
  rejectReview(f.list, f.seal(collector), "ASSESSOR");
  rejectReview(f.list, f.seal(historian), "ASSESSOR");
  const queue = f.decisions.queue_sha256;
  f.decisions.queue_sha256 = hash("different queue");
  rejectReview(f.list, f.seal(), "QUEUE_PIN");
  f.decisions.queue_sha256 = queue;
  write("case-002/followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n141005,91,50");
  rejectReview(f.list, f.seal(), "SOURCE_DIGEST");
});

it("rejects duplicate cases and reused or self-referential review evidence", () => {
  const f = reviewedQueue([fixture().stage("case-001"), fixture(1).stage("case-002")]);
  const second = f.entries[1];
  f.entries[1] = { ...f.entries[0] };
  rejectReview(f.list, f.seal(), "DUPLICATE_CASE");
  f.entries[1] = second;
  for (const reference_sha256 of [
    f.entries[0].reference_sha256,
    f.entries[0].report_sha256,
    f.list,
    f.decisions.queue_sha256,
    f.queue.cases[0].trust_sha256,
    f.queue.cases[1].policy_sha256,
    hash(read("case-001/after.service.csv")),
  ]) {
    second.reference_sha256 = reference_sha256;
    rejectReview(f.list, f.seal(), "REVIEW_REFERENCE");
  }
});

it("rejects a reassigned report, an incompatible action or a later-than-as-of decision", () => {
  const f = reviewedQueue([fixture().stage("case-001"), fixture(1).stage("case-002")]);
  const base = f.entries[1];
  for (const [patch, reason] of [
    [{ number: 0 }, "REVIEW_CASE"],
    [{ number: true }, "REVIEW_CASE"],
    [{ report_sha256: f.entries[0].report_sha256 }, "REVIEW_CASE"],
    [{ action: "REVIEW_TREND" }, "REVIEW_ACTION"],
    [{ reviewed_at_ms: 170001 }, "REVIEW_TIME"],
    [{ status: "APPROVED" }, "SCHEMA"],
  ] as const) {
    Object.assign(f.entries, { 1: { ...base, ...patch } });
    rejectReview(f.list, f.seal(), reason);
  }
});

it("separates synthetic reviewer records and never upgrades a held diagnosis", () => {
  const a = fixture();
  a.trust.dataset = a.collection.dataset = "SYNTHETIC";
  const f = reviewedQueue([a.stage("case-001")], true);
  const pin = f.seal();
  rejectReview(f.list, pin, "DATASET");
  const result = run("--check-review-synthetic", f.list, pin);
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    complete: true,
    queue: { scope: "SYNTHETIC_REGRESSION_ONLY", status: "INCONCLUSIVE" },
    defense_verdict: null,
  });
  f.entries[0].action = "MONITOR";
  expect(run("--check-review-synthetic", f.list, f.seal())).toMatchObject({
    status: 2,
    stdout: "",
  });
});

it("refuses a clock proof or a signature recycled as an independent review note", () => {
  const f = reviewedQueue([fixture().stage("case-001")]);
  for (const name of ["before.clock.json", "ledger.clock.json", "ledger.sig", "collection.sig"]) {
    f.entries[0].reference_sha256 = hash(read(`case-001/${name}`));
    rejectReview(f.list, f.seal(), "REVIEW_REFERENCE");
  }
});

it("rejects noncanonical review inputs without accepting a different or missing decision", () => {
  const f = reviewedQueue([fixture().stage("case-001")]);
  const pin = f.seal();
  const signoff = read("signoff.json");
  const duplicate = signoff.toString().replace("{", '{"dataset":"SYNTHETIC",');
  write("signoff.json", duplicate);
  rejectReview(f.list, hash(duplicate));
  write("signoff.json", signoff);
  const extra = Buffer.concat([read("decisions.json"), Buffer.from("\n")]);
  write("decisions.json", extra);
  write("decisions.sig", sign(null, extra, reviewer.privateKey));
  rejectReview(f.list, pin, "RECEIPT_PIN");
  const fresh = f.seal();
  renameSync(join(dir, "decisions.json"), join(dir, "moved.json"));
  symlinkSync("moved.json", join(dir, "decisions.json"));
  try {
    rejectReview(f.list, fresh);
  } finally {
    unlinkSync(join(dir, "decisions.json"));
    renameSync(join(dir, "moved.json"), join(dir, "decisions.json"));
  }
});

// Compare independent, immutable exports. Case numbers belong to one queue only.
const historyMode = "--compare-reviews";
function archiveReview(
  side: "previous" | "current",
  pins: string[],
  edit?: (f: ReturnType<typeof reviewedQueue>) => void,
  synthetic = false,
) {
  const f = reviewedQueue(pins, synthetic);
  const at = side === "previous" ? 160000 : 180000;
  for (const entry of f.entries) {
    entry.reviewed_at_ms = at;
    entry.reference_sha256 = hash(`${side}-note-${entry.number}`);
  }
  edit?.(f);
  const pin = f.seal(reviewer, at);
  const folder = join(dir, side);
  mkdirSync(folder, { recursive: true });
  for (const name of ["review.json", "signoff.json", "decisions.json", "decisions.sig"])
    copyFileSync(join(dir, name), join(folder, name));
  for (let i = 1; i <= pins.length; i++) {
    const name = `case-${String(i).padStart(3, "0")}`;
    cpSync(join(dir, name), join(folder, name), { recursive: true });
  }
  const replay = run(synthetic ? "--check-review-synthetic" : checkReview, f.list, pin);
  expect(replay.status, replay.stderr).not.toBe(2);
  return { args: [f.list, pin], sha: hash(replay.stdout), queue: f.queue };
}

it("matches review history by change rather than position and tracks pending acknowledgements", () => {
  const a = fixture().stage("case-001");
  const b = fixture(1).stage("case-002");
  const old = archiveReview("previous", [a, b], (f) => f.entries.shift());
  const now = archiveReview("current", [fixture(1).stage("case-001"), fixture().stage("case-002")]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    kind: "offline_review_history_v1",
    scope: "OBSERVATIONS_ONLY",
    previous_sha256: old.sha,
    current_sha256: now.sha,
    defense_verdict: null,
    status: "NO_NEW_ALERTS",
    cases: [
      { previous: 2, current: 1, observation: "UNCHANGED", review: "UPDATED" },
      { previous: 1, current: 2, observation: "UNCHANGED", review: "NEWLY_REVIEWED" },
    ],
    pending: [],
    removed: [],
  });
  expect(run(historyMode, ...old.args, ...now.args).stdout).toBe(result.stdout);
  expect(result.stdout).not.toContain("CHG-72");
  expect(result.stdout).not.toContain(target.device_sha256);
});

// Keep the exact baseline and immediate reading, replace only the later observation.
function laterTrial(latency = 525, cpu = 42, at = 165000) {
  const f = fixture();
  const last = f.trials[2];
  const seconds = at / 1000;
  for (const side of ["ingress", "egress"] as const) {
    const file = read(`followup.${side}.pcap`);
    for (let i = 24; i < file.length; i += 16 + file.readUInt32LE(i + 8))
      file.writeUInt32LE(seconds, i);
    write(`followup.${side}.pcap`, file);
  }
  write("followup.service.csv", `timestamp_ms,ok,latency_ms\n${at + 4},1,${latency}`);
  write("followup.events.csv", `timestamp_ms,event\n${at + 3},DETECT`);
  write("followup.resources.csv", `timestamp_ms,cpu_pct,memory_pct\n${at + 5},${cpu},52`);
  for (const role of Object.keys(last.sources) as (keyof typeof points)[]) {
    const suffix = ["ingress", "egress"].includes(role) ? "pcap" : "csv";
    last.sources[role].sha256 = hash(read(`followup.${role}.${suffix}`));
    last.sources[role].coverage = [at - 5, at + 14];
  }
  last.window = [at, at + 9];
  last.run_sha256 = f.trust.runs[2].run_sha256 = hash("later-run");
  last.evidence_sha256 = f.trust.runs[2].evidence_sha256 = hash("later-evidence");
  last.clock_proof_sha256 = calibration("followup", last.run_sha256, 0, 200000);
  f.ledger.coverage[1] = at + 100;
  return f;
}

it("finds an independent recurrence and a new resource breach in a later review", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")]);
  const later = laterTrial(525, 94);
  const now = archiveReview("current", [later.stage("case-001")], (f) => f.entries.pop());
  expect(now.queue.cases[0].status).toBe("RECURRENCE");
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status, result.stderr).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    status: "ALERT",
    incomplete: true,
    pending: [1],
    cases: [
      {
        observation: "LATER_FOLLOWUP",
        review: "REVIEW_MISSING",
        previous_report_sha256: old.queue.cases[0].report_sha256,
        current_report_sha256: now.queue.cases[0].report_sha256,
        changes: [
          {
            metric: "latency",
            result: "RECURRENCE",
            from: 290,
            to: 525,
            target: { max: 500, unit: "ms" },
            action: "TRACE_LATENCY",
            previous_sources: { service: hash(read("previous/case-001/followup.service.csv")) },
            current_sources: { service: later.trials[2].sources.service.sha256 },
          },
          {
            metric: "cpu",
            result: "NEW_BREACH",
            from: 4200,
            to: 9400,
            target: { max: 8500, unit: "bp" },
            action: "REVIEW_CPU",
          },
        ],
      },
    ],
  });
  expect(report.cases[0].changes).toHaveLength(2);
  expect(result.stdout).not.toContain(target.path_sha256);
});

it.each(["device", "path", "point", "config", "clock", "policy", "before", "after", "snapshot"])(
  "withholds review history on a different signed %s even when both records are valid",
  (part) => {
    const old = archiveReview("previous", [fixture().stage("case-001")]);
    const f = laterTrial(280);
    const other = hash(`different-${part}`);
    if (part === "device" || part === "path") {
      const field = part === "device" ? "device_sha256" : "path_sha256";
      f.trust[field] = f.ledger[field] = other;
      for (const t of f.trials) t[field] = other;
    } else if (part === "point") {
      f.trust.points.events = other;
      for (const t of f.trials) t.sources.events.point_sha256 = other;
    } else if (part === "config") {
      f.ledger.applied_config_sha256 = other;
      for (const t of f.trials.slice(1)) t.config_sha256 = other;
    } else if (part === "clock") {
      f.trust.max_clock_error_ms++;
    } else if (part === "policy") {
      write("policy.json", Buffer.concat([read("policy.json"), Buffer.from("\n")]));
      f.trust.policy_sha256 = f.collection.policy_sha256 = hash(read("policy.json"));
    } else if (part === "snapshot") {
      f.trials[2].snapshot_sha256 = f.trust.runs[2].snapshot_sha256 = other;
    } else {
      const i = part === "before" ? 0 : 1;
      f.trials[i].evidence_sha256 = f.trust.runs[i].evidence_sha256 = other;
    }
    const now = archiveReview("current", [f.stage("case-001")]);
    expect(now.queue.status).toBe("REPEATED_RETURN");
    const result = run(historyMode, ...old.args, ...now.args);
    expect(result.status, result.stderr).toBe(3);
    expect(JSON.parse(result.stdout).cases[0]).toMatchObject({
      observation: "INCOMPARABLE",
      blockers: ["BASIS_CHANGED"],
      changes: [],
    });
  },
);

it.each(["run", "evidence", "prior-case", "time", "loss"])(
  "withholds review history for %s without losing a current alert",
  (part) => {
    const base = fixture();
    const old = archiveReview("previous", [base.stage("case-001"), fixture(1).stage("case-002")]);
    const f = laterTrial(525, 42, part === "time" ? 140000 : 165000);
    const last = f.trials[2];
    if (part === "run" || part === "prior-case") {
      const reused = part === "run" ? base.trials[2].run_sha256 : hash("run-5");
      last.run_sha256 = f.trust.runs[2].run_sha256 = reused;
      last.clock_proof_sha256 = calibration("followup", reused, 0, 200000);
    }
    if (part === "evidence")
      last.evidence_sha256 = f.trust.runs[2].evidence_sha256 = base.trials[2].evidence_sha256;
    if (part === "loss") last.sources.events.missed = 1;
    const now = archiveReview("current", [f.stage("case-001")]);
    const result = run(historyMode, ...old.args, ...now.args);
    expect(result.status, result.stderr).toBe(part === "loss" ? 3 : 1);
    const row = JSON.parse(result.stdout).cases[0];
    expect(row.observation).toBe("INCOMPARABLE");
    expect(row.changes).toEqual([]);
    expect(row.blockers).toContain(
      part === "time" ? "FOLLOWUP_TIME" : part === "loss" ? "CURRENT_HELD" : "REUSED_FOLLOWUP",
    );
    if (part !== "loss") expect(row.current_status).toBe("RECURRENCE");
  },
);

it("flags a within-band history regression missed by two separate recovered series", () => {
  const low = fixture();
  write("followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n140005,20,52");
  low.trials[2].sources.resources.sha256 = hash(read("followup.resources.csv"));
  const old = archiveReview("previous", [low.stage("case-001")]);
  const now = archiveReview("current", [laterTrial(290, 38).stage("case-001")]);
  expect(old.queue.status).toBe("REPEATED_RETURN");
  expect(now.queue.status).toBe("REPEATED_RETURN");
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "ALERT",
    attention: [1],
    cases: [{ changes: [{ metric: "cpu", result: "WORSENED", from: 2000, to: 3800 }] }],
  });
});

it("distinguishes a return from resolution when an earlier escalation disappears", () => {
  const high = fixture();
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n140004,1,570");
  high.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  const old = archiveReview("previous", [high.stage("case-001")], (f) => {
    f.entries[0].action = "ESCALATE";
  });
  const now = archiveReview("current", [laterTrial(285).stage("case-001")]);
  expect(now.queue.status).toBe("REPEATED_RETURN");
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "ALERT",
    attention: [1],
    cases: [
      {
        escalation: "NOT_CARRIED",
        review: "UPDATED",
        changes: [{ metric: "latency", result: "BACK_IN_RANGE", from: 570, to: 285 }],
      },
    ],
  });
});

it("never infers a recovery from a removed case or counts a new one as a recurrence", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")], (f) => {
    f.entries[0].action = "ESCALATE";
  });
  const now = archiveReview("current", [fixture(1).stage("case-001")]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    incomplete: true,
    removed: [1],
    removed_escalations: [1],
    cases: [{ previous: null, observation: "ADDED", changes: [] }],
  });
});

it("holds an added-only or replacement history, not an all-clear", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")]);
  const now = archiveReview("current", [fixture().stage("case-001"), fixture(1).stage("case-002")]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "INCONCLUSIVE",
    incomplete: true,
    added: [2],
    removed: [],
    attention: [2],
  });
});

it("rejects a backdated update and reuse of a note for a different report", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")]);
  const first = archiveReview("current", [fixture().stage("case-001")], (f) => {
    f.entries[0].reviewed_at_ms = 159999;
  });
  expect(run(historyMode, ...old.args, ...first.args)).toMatchObject({ status: 2, stdout: "" });
  const second = archiveReview("current", [laterTrial(280).stage("case-001")], (f) => {
    f.entries[0].reference_sha256 = hash("previous-note-1");
  });
  expect(run(historyMode, ...old.args, ...second.args)).toMatchObject({ status: 2, stdout: "" });
});

it("accepts only an exact carried note and rejects any mutation of its decision", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")]);
  const current = (action: string) =>
    archiveReview("current", [fixture().stage("case-001")], (f) => {
      f.entries[0].reference_sha256 = hash("previous-note-1");
      f.entries[0].reviewed_at_ms = 160000;
      f.entries[0].action = action;
    });
  const exact = run(historyMode, ...old.args, ...current("MONITOR").args);
  expect(exact.status).toBe(0);
  expect(JSON.parse(exact.stdout).cases[0].review).toBe("UNCHANGED");
  expect(run(historyMode, ...old.args, ...current("ESCALATE").args)).toMatchObject({
    status: 2,
    stdout: "",
  });
});

it("replays both synthetic histories independently and does not turn a hold into success", () => {
  const f = fixture();
  f.trust.dataset = f.collection.dataset = "SYNTHETIC";
  const stage = () => [f.stage("case-001")];
  const old = archiveReview("previous", stage(), (q) => q.entries.pop(), true);
  const now = archiveReview("current", stage(), undefined, true);
  const args = [...old.args, ...now.args];
  const mode = "--compare-reviews-synthetic";
  const result = run(mode, ...args);
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "INCONCLUSIVE",
    scope: "SYNTHETIC_REGRESSION_ONLY",
    incomplete: true,
    cases: [{ observation: "UNCHANGED", review: "NEWLY_REVIEWED", changes: [] }],
  });
  expect(run(historyMode, ...args)).toMatchObject({ status: 2, stdout: "" });
  expect(run(mode, ...args, "extra")).toMatchObject({ status: 2, stdout: "" });
});

it("holds a replacement measured before the preceding review, even if both queues recover", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")]);
  const now = archiveReview("current", [laterTrial(280, 42, 160000).stage("case-001")]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout).cases[0].blockers).toContain("FOLLOWUP_TIME");
});

it("withholds touching detection ranges across otherwise comparable later readings", () => {
  function bounded(f: Fixture, at: number, delay: number) {
    // Both follow-ups are strictly faster than the shared immediate observation at 9ms.
    const egress = read("followup.egress.pcap");
    for (let i = 24; i < egress.length; i += 16 + egress.readUInt32LE(i + 8))
      egress.writeUInt32LE(2000 + Math.floor(egress.readUInt32LE(i + 4) / 2), i + 4);
    write("followup.egress.pcap", egress);
    const last = f.trials[2];
    last.sources.egress.sha256 = hash(egress);
    last.clock_error_ms = 1;
    last.clock_proof_sha256 = calibration("followup", last.run_sha256, 1, 200000);
    for (const [i, stamp] of [
      [1, 120009],
      [2, at + delay],
    ]) {
      const name = `${f.trials[i].phase}.events.csv`;
      write(name, `timestamp_ms,event\n${stamp},DETECT`);
      f.trials[i].sources.events.sha256 = hash(read(name));
    }
    return f.stage("case-001");
  }
  const old = archiveReview("previous", [bounded(fixture(), 140000, 2)]);
  const now = archiveReview("current", [bounded(laterTrial(280), 165000, 6)]);
  expect(old.queue.cases[0].blockers).toEqual([]);
  expect(now.queue.cases[0].blockers).toEqual([]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(JSON.parse(result.stdout).cases[0]).toMatchObject({
    blockers: ["DETECTION_TREND"],
    changes: [],
    observation: "INCOMPARABLE",
  });
});

it("blocks reusing the other snapshot's source as a new review note", () => {
  const old = archiveReview("previous", [fixture().stage("case-001")]);
  const now = archiveReview("current", [laterTrial(285).stage("case-001")], (f) => {
    f.entries[0].reference_sha256 = hash(read("previous/case-001/followup.service.csv"));
  });
  expect(run(historyMode, ...old.args, ...now.args)).toMatchObject({ status: 2, stdout: "" });
});

it("applies both signatures and pins, rejecting time reversal, symlinks and a corrupt final case", () => {
  const pins = [fixture().stage("case-001"), fixture(1).stage("case-002")];
  const old = archiveReview("previous", pins);
  const now = archiveReview("current", pins);
  const args = [...old.args, ...now.args];
  const reject = (params = args) => {
    const result = run(historyMode, ...params);
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).not.toContain(dir);
  };
  expect(run(historyMode, ...args).status).toBe(0);
  for (let i = 0; i < args.length; i++) reject(args.map((v, n) => (n === i ? hash("wrong") : v)));
  const previous = join(dir, "previous");
  const current = join(dir, "current");
  const saved = join(dir, "old-review");
  renameSync(previous, saved);
  renameSync(current, previous);
  renameSync(saved, current);
  reject([...now.args, ...old.args]);
  renameSync(current, saved);
  renameSync(previous, current);
  renameSync(saved, previous);
  for (const path of [previous, join(current, "case-002")]) {
    renameSync(path, saved);
    try {
      symlinkSync(saved, path, "dir");
      reject();
    } finally {
      unlinkSync(path);
      renameSync(saved, path);
    }
  }
  write("current/case-002/ledger.sig", Buffer.alloc(64));
  reject();
});

it("keeps the cause of an earlier hold and signals a removed active diagnosis", () => {
  const loss = fixture();
  loss.trials[2].sources.events.missed = 5;
  const a = loss.stage("case-001");
  const breach = fixture(1);
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n141004,1,550");
  breach.trials[2].sources.service.sha256 = hash(read("followup.service.csv"));
  const old = archiveReview("previous", [a, breach.stage("case-002")]);
  const now = archiveReview("current", [laterTrial(285).stage("case-001")]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "ALERT",
    incomplete: true,
    attention: [1],
    removed: [2],
    removed_alerts: [2],
    cases: [
      {
        blockers: ["PREVIOUS_HELD"],
        previous_blockers: ["PROVENANCE", "followup:events:LOSS"],
        current_blockers: [],
        changes: [],
        next_action: "COLLECT_EVIDENCE",
      },
    ],
  });
});

it("flags a cross-review worsening even when a prior breach was still out of band", () => {
  const before = fixture();
  const oldFile = read("followup.egress.pcap").subarray(0, 24 + 104 * 8);
  write("followup.egress.pcap", oldFile);
  before.trials[2].sources.egress.sha256 = hash(oldFile);
  const old = archiveReview("previous", [before.stage("case-001")]);
  const after = laterTrial(280);
  const newFile = read("followup.egress.pcap").subarray(0, 24 + 104 * 7);
  write("followup.egress.pcap", newFile);
  after.trials[2].sources.egress.sha256 = hash(newFile);
  const now = archiveReview("current", [after.stage("case-001")]);
  const result = run(historyMode, ...old.args, ...now.args);
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout).cases[0].changes).toMatchObject([
    {
      metric: "match",
      result: "WORSENED",
      from: 8000,
      to: 7000,
      previous_fraction: { numerator: 8, denominator: 10 },
      current_fraction: { numerator: 7, denominator: 10 },
    },
  ]);
});

const verifyHistory = "--verify-history";

// The delivered file is never evidence. Build both snapshots independently before delivery.
function deliverHistory(
  variant: "quiet" | "alert" | "held" | "synthetic" | "synthetic alert" = "quiet",
) {
  const synthetic = variant.startsWith("synthetic");
  const before = fixture();
  if (synthetic) before.trust.dataset = before.collection.dataset = "SYNTHETIC";
  const old = archiveReview("previous", [before.stage("case-001")], undefined, synthetic);
  const later = variant === "alert" ? laterTrial(525, 94) : before;
  const now = archiveReview(
    "current",
    [later.stage("case-001")],
    (q) => {
      if (variant === "held" || variant === "alert") q.entries.pop();
      if (variant === "synthetic alert") q.entries[0].action = "ESCALATE";
    },
    synthetic,
  );
  const args = [...old.args, ...now.args];
  const original = run(synthetic ? "--compare-reviews-synthetic" : historyMode, ...args);
  expect(original.stderr).toBe("");
  expect(original.stdout.endsWith("\n")).toBe(true);
  write("history.json", original.stdout);
  return {
    old,
    now,
    args,
    original,
    mode: synthetic ? "--verify-history-synthetic" : verifyHistory,
  };
}

it.each([
  ["quiet", 0, "NO_NEW_ALERTS", false],
  ["alert", 1, "ALERT", true],
  ["held", 3, "INCONCLUSIVE", true],
  ["synthetic", 3, "INCONCLUSIVE", true],
  ["synthetic alert", 1, "ALERT", true],
] as const)(
  "verifies delivered history without changing the %s result",
  async (variant, code, status, incomplete) => {
    const { old, now, args, original, mode } = deliverHistory(variant);
    expect(original.status).toBe(code);
    const result = run(mode, ...args);
    expect(result.status, result.stderr).toBe(code);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      kind: "offline_review_history_check_v1",
      scope: variant.startsWith("synthetic") ? "SYNTHETIC_REGRESSION_ONLY" : "OBSERVATIONS_ONLY",
      byte_match: true,
      history_sha256: hash(original.stdout),
      history_bytes: Buffer.byteLength(original.stdout),
      previous_sha256: old.sha,
      current_sha256: now.sha,
      status,
      incomplete,
      defense_verdict: null,
    });
    expect(result.stdout.endsWith("\n")).toBe(true);
    // Both browser readers must accept the exact bytes emitted by the bundled commands.
    const doc = await openHistory(new File([original.stdout], "history.json"));
    const receipt = await openReceipt(new File([result.stdout], "check.json"));
    expect(receiptDifferences(doc, receipt)).toEqual([]);
    expect(run(mode, ...args).stdout).toBe(result.stdout);
    expect(read("history.json")).toEqual(Buffer.from(original.stdout));
  },
);

function rejectDelivery(args: string[], reason?: string) {
  const result = run(...args);
  expect(result).toMatchObject({ status: 2, stdout: "" });
  expect(result.stderr).not.toContain(dir);
  expect(result.stderr).not.toContain("private-field");
  if (reason) expect(result.stderr).toBe(`Provenance rejected: ${reason}.\n`);
  else expect(result.stderr).toBe("Invalid or missing diagnostic review input.\n");
}

it("compares delivered history bytes without parsing or normalizing them", () => {
  const { args, mode, original } = deliverHistory("alert");
  const raw = original.stdout;
  const variants = [
    raw.slice(0, -1),
    raw.slice(0, -1) + "\r\n",
    "\ufeff" + raw,
    JSON.stringify(JSON.parse(raw), null, 2) + "\n",
    raw.replace('"ALERT"', '"NO_NEW_ALERTS"'),
    raw + "private-field",
    Buffer.concat([Buffer.from(raw), Buffer.from([0xff])]),
    Buffer.alloc(historyLimit),
  ];
  for (const value of variants) {
    write("history.json", value);
    rejectDelivery([mode, ...args], "HISTORY_MISMATCH");
  }
  // The existing command never consults a stale verification target.
  expect(run(historyMode, ...args).stdout).toBe(raw);
});

it("only accepts a bounded regular history.json at the bundle root", () => {
  const { args, mode } = deliverHistory();
  const file = join(dir, "history.json");
  renameSync(file, join(dir, "delivered.json"));
  rejectDelivery([mode, ...args]);
  symlinkSync("delivered.json", file);
  try {
    rejectDelivery([mode, ...args]);
  } finally {
    unlinkSync(file);
  }
  write("history.json", Buffer.alloc(historyLimit + 1));
  rejectDelivery([mode, ...args]);
  write("history.json", "");
  rejectDelivery([mode, ...args]);
});

it("rechecks both signers and the archived sources even when the delivered history is unchanged", () => {
  const { args, mode } = deliverHistory("alert");
  for (const side of ["previous", "current"]) {
    for (const file of ["decisions.sig", "case-001/collection.sig", "case-001/ledger.sig"]) {
      const path = `${side}/${file}`;
      const valid = read(path);
      write(path, Buffer.alloc(64));
      rejectDelivery([mode, ...args], "SIGNATURE");
      write(path, valid);
    }
    const path = `${side}/case-001/followup.service.csv`;
    const valid = read(path);
    write(path, valid.toString().replace(/,\d+$/, ",360"));
    rejectDelivery([mode, ...args], "SOURCE_DIGEST");
    write(path, valid);
  }
  expect(run(mode, ...args).status).toBe(1);
});

it("requires all four external pins and a matching dataset for history verification", () => {
  const { args, mode } = deliverHistory();
  rejectDelivery([mode, ...args.slice(1)]);
  rejectDelivery([mode, ...args, "private-field"]);
  for (let i = 0; i < args.length; i++) {
    const pins = args.map((v, j) => (i === j ? hash("other") : v));
    rejectDelivery([mode, ...pins], i % 2 === 0 ? "BATCH_PIN" : "SIGNOFF_PIN");
  }
  rejectDelivery(["--verify-history-synthetic", ...args], "DATASET");
  rejectDelivery([mode, ...deliverHistory("synthetic").args], "DATASET");
});

it("does not accept another valid history just because its status matches", () => {
  const { old, original, mode } = deliverHistory();
  const next = archiveReview("current", [fixture().stage("case-001")], (q) => {
    q.entries[0].reference_sha256 = hash("replacement-note");
  });
  const pins = [...old.args, ...next.args];
  const newer = run(historyMode, ...pins);
  expect(newer.status).toBe(0);
  expect(newer.stdout).not.toBe(original.stdout);
  rejectDelivery([mode, ...pins], "HISTORY_MISMATCH");
  write("history.json", newer.stdout);
  expect(run(mode, ...pins).status).toBe(0);
});

// Labels are explicit test expectations, not an oracle derived from the diagnostic output.
const assessor = generateKeyPairSync("ed25519");
const expected = {
  availability: "WITHIN",
  latency: "WITHIN",
  detection: "WITHIN",
  match: "WITHIN",
  cpu: "WITHIN",
  memory: "WITHIN",
};
function benchmark(synthetic = false, offset = 0, policyName = "Local") {
  const f = fixture(offset, policyName);
  const dataset = synthetic ? "SYNTHETIC" : "OBSERVATION";
  f.collection.dataset = f.trust.dataset = dataset;
  const sample = {
    trust_sha256: "",
    policy_sha256: f.trust.policy_sha256,
    reference_sha256: hash(`independent evidence-${offset}`),
    labels: {
      before: { ...expected, latency: "OUTSIDE" },
      after: { ...expected },
      followup: { ...expected },
    },
  };
  const truth = { kind: "diagnosis_truth_v1", dataset, cases: [sample] };
  // Freeze the enrollment outside the sample folders. Never use an input-supplied path.
  function seal(key = assessor, folderName = "case-001") {
    sample.trust_sha256 = f.stage(folderName);
    return enroll(key);
  }
  function enroll(key = assessor) {
    const truth_sha256 = receipt("truth", truth, key.privateKey);
    write(
      "benchmark.json",
      JSON.stringify({
        kind: "diagnosis_benchmark_v1",
        dataset,
        truth_sha256,
        assessor_spki: spki(key.publicKey),
      }),
    );
    return hash(read("benchmark.json"));
  }
  return { ...f, sample, truth, seal, enroll };
}

const evaluate = (pin: string, rc: number, synthetic = false) => {
  const result = run(synthetic ? "--score-synthetic" : "--score-diagnostics", pin);
  expect(result.status, result.stderr).toBe(rc);
  expect(result.stderr).not.toContain(dir);
  if (rc === 2) {
    expect(result.stdout).toBe("");
    return;
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout);
};

const cohortMode = "--score-cohort";
const demoCohort = "--score-cohort-synthetic";
function labeledCohort(
  size = 1,
  synthetic = false,
  prepare?: (f: Fixture) => void,
  splitPolicies = false,
) {
  const r = registry(size, synthetic, prepare, splitPolicies);
  const dataset = synthetic ? "SYNTHETIC" : "OBSERVATION";
  const cases = r.assets.cases.map(({ trust_sha256 }, i) => ({
    trust_sha256,
    policy_sha256: hash(read(`inbox/hidden-${size - i}/policy.json`)),
    reference_sha256: hash(`independent label reference ${i}`),
    labels: {
      before: { ...expected, latency: "OUTSIDE" },
      after: { ...expected },
      followup: { ...expected },
    },
  }));
  const rules = [...new Set(cases.map((c) => c.policy_sha256))].map((policy_sha256) => ({
    policy_sha256,
    min_cases: 1,
    min_positive: 1,
    min_negative: 1,
    max_fp_bp: 0,
    max_fn_bp: 0,
    max_abstention_bp: 0,
  }));
  function seal(key = assessor) {
    const truth_sha256 = receipt(
      "truth",
      { kind: "diagnosis_truth_v1", dataset, cases },
      key.privateKey,
    );
    write(
      "benchmark.json",
      JSON.stringify({
        kind: "diagnosis_benchmark_v1",
        dataset,
        truth_sha256,
        assessor_spki: spki(key.publicKey),
      }),
    );
    write(
      "cohort.json",
      JSON.stringify({
        kind: "offline_cohort_v1",
        dataset,
        policies: rules,
        batch_sha256: r.batch_sha256,
        binding_sha256: r.seal(),
        benchmark_sha256: hash(read("benchmark.json")),
      }),
    );
    return hash(read("cohort.json"));
  }
  const check = () => run(synthetic ? demoCohort : cohortMode, seal());
  return { r, cases, rules, seal, check };
}

it("cohort independent labeled cohort joins reversed truth by digest and preserves the verified queue", () => {
  const c = labeledCohort(2);
  c.cases.reverse();
  const pin = c.seal();
  const source = run(bindMode, c.r.batch_sha256, hash(read("binding.json")));
  expect(source.status, source.stderr).toBe(0);
  const result = run(cohortMode, pin);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    kind: "offline_cohort_report_v1",
    dataset: "OBSERVATION",
    scope: "CRITERIA_ONLY",
    cohort_sha256: pin,
    status: "MEETS_LIMITS",
    incomplete: false,
    defense_verdict: null,
    binding_report_sha256: hash(source.stdout),
    queue_sha256: JSON.parse(source.stdout).queue_sha256,
    accuracy: {
      benchmark_sha256: hash(read("benchmark.json")),
      truth_sha256: hash(read("truth.json")),
      cases: [
        { number: 1, trust_sha256: c.cases[0].trust_sha256 },
        { number: 2, trust_sha256: c.cases[1].trust_sha256 },
      ],
      policies: [{ total: { tp: 2, tn: 34, decided: 36, withheld: 0 } }],
    },
    links: [
      { number: 1, batch_number: 2, status: "MATCH" },
      { number: 2, batch_number: 1, status: "MATCH" },
    ],
    checks: [
      {
        policy_sha256: c.rules[0].policy_sha256,
        cases: 2,
        limits: c.rules[0],
        exceeded: [],
        insufficient: [],
      },
    ],
  });
  expect(run(cohortMode, pin).stdout).toBe(result.stdout);
  for (const value of [target.device_sha256, spki(assessor.publicKey), "hidden-", "CHG-72", dir])
    expect(result.stdout).not.toContain(value);
});

function cohortError(pin: string, code: string) {
  expect(run(cohortMode, pin)).toMatchObject({
    status: 2,
    stdout: "",
    stderr: `Provenance rejected: ${code}.\n`,
  });
}

it("cohort rejects a missing truth row, an unrelated case or a duplicate reference", () => {
  const c = labeledCohort(2);
  const last = c.cases.pop()!;
  cohortError(c.seal(), "COHORT_CASE");
  c.cases.push({ ...last, trust_sha256: hash("not enrolled") });
  cohortError(c.seal(), "COHORT_CASE");
  c.cases[1] = { ...last, reference_sha256: c.cases[0].reference_sha256 };
  cohortError(c.seal(), "DUPLICATE_CASE");
  c.cases[1] = { ...last, policy_sha256: hash("unapproved") };
  cohortError(c.seal(), "POLICY");
});

it("cohort rejects an assessor shared with either register, collector or original ledger", () => {
  const c = labeledCohort();
  for (const key of [assetOwner, changeOwner, collector, historian])
    cohortError(c.seal(key), "ASSESSOR");
});

it("cohort rejects late signature corruption and cannot score a saved result", () => {
  const c = labeledCohort(2);
  const pin = c.seal();
  write("report.json", run(cohortMode, pin).stdout);
  write("inbox/hidden-1/ledger.sig", Buffer.alloc(64));
  cohortError(pin, "SIGNATURE");
  write("truth.sig", Buffer.alloc(64));
  cohortError(pin, "SIGNATURE");
  cohortError(hash("not authorized"), "COHORT_PIN");
});

it("cohort holds only the mismatched case in reversed truth order without dropping unknown truth", () => {
  const c = labeledCohort(2);
  c.r.assets.cases[0].record!.device_sha256 = wrongReference;
  c.r.changes.cases[0].record = null;
  c.cases[0].labels.after.cpu = "UNKNOWN";
  c.cases.reverse();
  const result = c.check();
  expect(result.status, result.stderr).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    status: "REGISTER_MISMATCH",
    incomplete: true,
    links: [
      { number: 1, batch_number: 2, status: "MATCH" },
      {
        number: 2,
        batch_number: 1,
        status: "MISMATCH",
        mismatches: ["ASSET_DEVICE"],
        unknown: ["CHANGE_RECORD"],
      },
    ],
    accuracy: {
      status: "INCOMPLETE",
      policies: [
        {
          total: {
            total: 36,
            known: 35,
            decided: 18,
            held_positive: 1,
            held_negative: 16,
            unknown_truth: 1,
            tp: 1,
            tn: 17,
            fp: 0,
            fn: 0,
          },
        },
      ],
    },
  });
  expect(report.accuracy.cases[1].outcomes.after.cpu).toBe("NO_TRUTH");
  expect(report.accuracy.cases[1].outcomes.before.latency).toBe("HELD_POSITIVE");
  expect(report.accuracy.cases[1].blockers).toContain("REGISTER_MISMATCH");
  expect(result.stdout).not.toContain(wrongReference);
});

it("cohort holds an unconfirmed independent record even with permissive abstention limits", () => {
  const c = labeledCohort(2);
  c.rules[0].max_abstention_bp = 10000;
  c.r.changes.cases[1].record = null;
  const result = c.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "INSUFFICIENT",
    incomplete: true,
    accuracy: {
      policies: [
        {
          total: {
            total: 36,
            decided: 18,
            withheld: 18,
            abstention_rate: { numerator: 18, denominator: 36, bp: 5000 },
          },
        },
      ],
    },
  });
});

it("cohort holds all metrics when original quality or an interior egress time is invalid", () => {
  const c = labeledCohort(1, false, (f) => {
    const file = "after.egress.pcap";
    const p = read(file);
    p.writeUInt32LE(12000, 24 + 16 + p.readUInt32LE(32) + 4);
    write(file, p);
    f.trials[1].sources.egress.sha256 = hash(p);
  });
  c.rules[0].max_abstention_bp = 10000;
  const result = c.check();
  expect(result.status, result.stderr).toBe(3);
  const doc = JSON.parse(result.stdout);
  expect(doc.accuracy.policies[0].total).toMatchObject({ withheld: 18, decided: 0 });
  expect(doc.accuracy.cases[0].blockers).toContain("EGRESS_WINDOW");
});

it("cohort limits compare the exact false positive fraction before truncation and honor equality", () => {
  const c = labeledCohort();
  c.cases[0].labels.before.latency = "WITHIN";
  c.cases[0].labels.after.latency = "OUTSIDE";
  const limits = c.rules[0];
  limits.max_fp_bp = 588;
  limits.max_fn_bp = 10000;
  const over = c.check();
  expect(over.status, over.stderr).toBe(1);
  const report = JSON.parse(over.stdout);
  expect(report.status).toBe("LIMIT_EXCEEDED");
  expect(report.accuracy.policies[0].total.false_positive_rate).toEqual({
    numerator: 1,
    denominator: 17,
    bp: 588,
  });
  expect(report.checks[0].exceeded).toEqual(["FALSE_POSITIVE_RATE"]);
  limits.max_fp_bp = 589;
  const within = c.check();
  expect(within.status, within.stderr).toBe(0);
  expect(JSON.parse(within.stdout)).toMatchObject({
    status: "MEETS_LIMITS",
    accuracy: { status: "DISAGREEMENT" },
  });
});

it("cohort limits do not pass absent positive or negative denominators", () => {
  const c = labeledCohort();
  c.cases[0].labels.before.latency = "WITHIN";
  c.rules[0].max_fp_bp = 10000;
  const negative = c.check();
  expect(negative.status, negative.stderr).toBe(3);
  expect(JSON.parse(negative.stdout).checks[0].insufficient).toEqual(["POSITIVE_SUPPORT"]);
  for (const row of Object.values(c.cases[0].labels)) {
    for (const k of Object.keys(row) as (keyof typeof row)[]) row[k] = "OUTSIDE";
  }
  c.rules[0].max_fn_bp = 10000;
  const positive = c.check();
  expect(positive.status, positive.stderr).toBe(3);
  expect(JSON.parse(positive.stdout).checks[0].insufficient).toEqual(["NEGATIVE_SUPPORT"]);
});

it("cohort limits retain unknown truth without reporting a zero error rate", () => {
  const c = labeledCohort();
  for (const row of Object.values(c.cases[0].labels)) {
    for (const k of Object.keys(row) as (keyof typeof row)[]) row[k] = "UNKNOWN";
  }
  const result = c.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "INSUFFICIENT",
    incomplete: true,
    accuracy: {
      policies: [
        {
          total: { unknown_truth: 18, withheld: 0, abstention_rate: { denominator: 0, bp: null } },
        },
      ],
    },
    checks: [
      { insufficient: ["POSITIVE_SUPPORT", "NEGATIVE_SUPPORT", "UNKNOWN_TRUTH"], exceeded: [] },
    ],
  });
});

it("cohort limits retain simultaneous errors, hold rate and missing truth", () => {
  const c = labeledCohort(2);
  c.cases[0].labels.after.cpu = "OUTSIDE";
  c.cases[1].labels.before.cpu = "UNKNOWN";
  c.r.assets.cases[1].record = null;
  const result = c.check();
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "LIMIT_EXCEEDED",
    incomplete: true,
    checks: [
      { exceeded: ["FALSE_NEGATIVE_RATE", "ABSTENTION_RATE"], insufficient: ["UNKNOWN_TRUTH"] },
    ],
    accuracy: {
      policies: [
        {
          total: {
            total: 36,
            known: 35,
            decided: 18,
            fn: 1,
            held_positive: 1,
            held_negative: 16,
            abstention_rate: { numerator: 17, denominator: 35 },
          },
        },
      ],
    },
  });
});

it("cohort limits match by policy digest, never pool support or apply the first rule twice", () => {
  const c = labeledCohort(2, false, undefined, true);
  c.rules[0].min_cases = 2;
  c.rules[1].min_positive = 2;
  c.rules.reverse();
  const result = c.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "INSUFFICIENT",
    incomplete: true,
    checks: [
      {
        policy_sha256: c.cases[0].policy_sha256,
        cases: 1,
        insufficient: ["CASE_SUPPORT"],
        limits: c.rules[1],
      },
      {
        policy_sha256: c.cases[1].policy_sha256,
        cases: 1,
        insufficient: ["POSITIVE_SUPPORT"],
        limits: c.rules[0],
      },
    ],
  });
});

it.each(["duplicate", "missing", "extra", "swapped"])(
  "cohort rejects %s policy enrollment",
  (kind) => {
    const c = labeledCohort();
    const rule = { ...c.rules[0] };
    if (kind === "missing") c.rules.length = 0;
    if (kind === "duplicate") c.rules.push(rule);
    if (kind === "extra") c.rules.push({ ...rule, policy_sha256: wrongReference });
    if (kind === "swapped") c.rules[0].policy_sha256 = wrongReference;
    cohortError(c.seal(), "COHORT_POLICY");
  },
);

it.each(["zero", "negative", "high", "decimal", "boolean", "unexpected"])(
  "cohort rejects %s limits",
  (kind) => {
    const c = labeledCohort();
    const limit = c.rules[0];
    if (kind === "zero") limit.min_positive = 0;
    if (kind === "negative") limit.max_fn_bp = -1;
    if (kind === "high") limit.max_abstention_bp = 10001;
    if (kind === "decimal") limit.min_cases = 1.5;
    if (kind === "boolean") Object.assign(limit, { min_negative: true });
    if (kind === "unexpected") Object.assign(limit, { ignored: "unused" });
    expect(c.check()).toMatchObject({ status: 2, stdout: "" });
  },
);

it("cohort synthetic controls calculate counts without allowing a field pass or mixing modes", () => {
  const c = labeledCohort(1, true);
  const pin = c.seal();
  cohortError(pin, "COHORT_SCOPE");
  const clean = run(demoCohort, pin);
  expect(clean.status, clean.stderr).toBe(3);
  expect(JSON.parse(clean.stdout)).toMatchObject({
    scope: "SYNTHETIC_REGRESSION_ONLY",
    status: "SYNTHETIC_ONLY",
    incomplete: true,
    defense_verdict: null,
    binding_status: "UNCONFIRMED",
    queue_status: "INCONCLUSIVE",
    accuracy: { status: "AGREEMENT", policies: [{ total: { tp: 1, tn: 17, decided: 18 } }] },
    links: [{ status: "UNCONFIRMED", unknown: ["OBSERVATION_HELD"] }],
  });
  c.cases[0].labels.after.cpu = "OUTSIDE";
  const negative = c.check();
  expect(negative.status, negative.stderr).toBe(1);
  expect(JSON.parse(negative.stdout)).toMatchObject({
    status: "LIMIT_EXCEEDED",
    incomplete: true,
    checks: [{ exceeded: ["FALSE_NEGATIVE_RATE"] }],
  });
  const observation = labeledCohort();
  expect(run(demoCohort, observation.seal())).toMatchObject({ status: 2, stdout: "" });
});

it("cohort synthetic controls never discard source quality or register uncertainty", () => {
  const c = labeledCohort(2, true, (f) => {
    if (f.trials[0].window[0] === 100000) f.trials[0].sources.service.missed = 1;
  });
  c.r.assets.cases[1].record = null;
  c.rules[0].max_abstention_bp = 10000;
  const result = c.check();
  expect(result.status, result.stderr).toBe(3);
  const report = JSON.parse(result.stdout);
  expect(report.accuracy.policies[0].total).toMatchObject({ known: 36, withheld: 36, decided: 0 });
  expect(report.accuracy.cases[0].blockers).toContain("before:service:LOSS");
  expect(report.accuracy.cases[1].blockers).toContain("REGISTER_UNCONFIRMED");
});

it("cohort separates an accurately identified recurrence from a defense verdict", () => {
  const c = labeledCohort(1, false, relapse);
  c.cases[0].labels.followup.latency = "OUTSIDE";
  const result = c.check();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "MEETS_LIMITS",
    queue_status: "RECURRENCE",
    binding_status: "MATCH",
    defense_verdict: null,
    accuracy: { policies: [{ total: { tp: 2, tn: 16 } }] },
  });
});

it("cohort rejects truth references that alias source evidence or the policy", () => {
  const c = labeledCohort(2);
  for (const file of [
    "inbox/hidden-1/before.ingress.pcap",
    "inbox/hidden-2/policy.json",
    "inbox/hidden-1/change.json",
    "inbox/hidden-1/ledger.json",
    "assets.json",
    "changes.json",
    "review.json",
  ]) {
    c.seal();
    c.cases[0].reference_sha256 = hash(read(file));
    cohortError(c.seal(), "REFERENCE_ALIAS");
  }
});

it("cohort rejects changed plans, forged benchmark or swapped dataset even with valid original observation files", () => {
  const c = labeledCohort();
  const pin = c.seal();
  const raw = read("cohort.json");
  const plan = JSON.parse(raw.toString());
  write("cohort.json", Buffer.concat([raw, Buffer.from("\n")]));
  cohortError(pin, "COHORT_PIN");
  for (const [key, code] of [
    ["batch_sha256", "REGISTER_SCOPE"],
    ["binding_sha256", "BINDING_PIN"],
    ["benchmark_sha256", "BENCHMARK_PIN"],
  ]) {
    write("cohort.json", JSON.stringify({ ...plan, [key]: wrongReference }));
    cohortError(hash(read("cohort.json")), code);
  }
  write("cohort.json", raw);
  write("truth.json", Buffer.concat([read("truth.json"), Buffer.from("\n")]));
  cohortError(pin, "SIGNATURE");
});

it("cohort rejects symlinked criteria and incomplete registers without exposing inputs", () => {
  const c = labeledCohort(2);
  const pin = c.seal();
  renameSync(join(dir, "cohort.json"), join(dir, "private-criteria"));
  symlinkSync(join(dir, "private-criteria"), join(dir, "cohort.json"));
  try {
    expect(run(cohortMode, pin)).toMatchObject({
      status: 2,
      stdout: "",
      stderr: "Invalid or missing diagnostic benchmark input.\n",
    });
  } finally {
    unlinkSync(join(dir, "cohort.json"));
  }
  c.r.changes.cases.pop();
  cohortError(c.seal(), "REGISTER_CASE");
});

it("cohort rejects a direct report, queue or binding result used as its own truth evidence", () => {
  const c = labeledCohort(2);
  const queue = run(intake, c.r.batch_sha256);
  const binding = run(bindMode, c.r.batch_sha256, c.r.seal());
  expect([queue.status, binding.status]).toEqual([0, 0]);
  for (const digest of [
    hash(queue.stdout),
    hash(binding.stdout),
    JSON.parse(queue.stdout).cases[1].report_sha256,
  ]) {
    c.cases[0].reference_sha256 = digest;
    cohortError(c.seal(), "REFERENCE_ALIAS");
  }
});

it("cohort links preserve single report identities and pinned external sources per case", () => {
  const c = labeledCohort(2);
  c.cases.reverse();
  const result = c.check();
  const queue = JSON.parse(run(intake, c.r.batch_sha256).stdout);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.batch_sha256).toBe(c.r.batch_sha256);
  expect(report.binding_sha256).toBe(hash(read("binding.json")));
  expect(report.links.map((x: { report_sha256: string }) => x.report_sha256)).toEqual([
    queue.cases[1].report_sha256,
    queue.cases[0].report_sha256,
  ]);
});

it("cohort limits never offset a poorly performing policy with another one", () => {
  const c = labeledCohort(2, false, undefined, true);
  c.cases[1].labels.after.memory = "OUTSIDE";
  c.rules[0].max_fn_bp = 10000;
  c.rules.reverse();
  const fail = c.check();
  expect(fail.status, fail.stderr).toBe(1);
  const report = JSON.parse(fail.stdout);
  expect(report.checks).toMatchObject([{ exceeded: [] }, { exceeded: ["FALSE_NEGATIVE_RATE"] }]);
  expect(report.accuracy.policies[1].total.false_negative_rate).toEqual({
    numerator: 1,
    denominator: 2,
    bp: 5000,
  });
  c.rules[0].max_fn_bp = 5000;
  const equal = c.check();
  expect(equal.status, equal.stderr).toBe(0);
  expect(JSON.parse(equal.stdout)).toMatchObject({
    status: "MEETS_LIMITS",
    accuracy: { status: "DISAGREEMENT" },
  });
});

it("cohort limits cannot hide a missing label behind high coverage or asymmetrical minima", () => {
  const c = labeledCohort();
  c.cases[0].labels.after.cpu = "UNKNOWN";
  c.rules[0].min_negative = 17;
  const result = c.check();
  expect(result.status, result.stderr).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "INSUFFICIENT",
    incomplete: true,
    checks: [{ insufficient: ["NEGATIVE_SUPPORT", "UNKNOWN_TRUTH"] }],
    accuracy: {
      policies: [
        { total: { coverage: { numerator: 17, denominator: 17, bp: 10000 }, unknown_truth: 1 } },
      ],
    },
  });
});

it("cohort rejects duplicates and oversize plan bytes before parsing untrusted cases", () => {
  const c = labeledCohort();
  c.seal();
  const raw = read("cohort.json");
  for (const invalid of [
    Buffer.concat([raw, Buffer.alloc(8193, 32)]),
    Buffer.from(raw.toString().replace("{", '{"dataset":"OBSERVATION",')),
    Buffer.concat([Buffer.from([0xff]), raw]),
  ]) {
    write("cohort.json", invalid);
    expect(run(cohortMode, hash(invalid))).toMatchObject({ status: 2, stdout: "" });
  }
});

it("cohort holds incomplete signed evidence without confusing it with a wrong decision", () => {
  const c = labeledCohort(2, false, (f) => {
    if (f.trials[0].window[0] === 100000) f.trials[2].sources.service.missed = 1;
  });
  c.rules[0].max_abstention_bp = 4999;
  const over = c.check();
  expect(over.status, over.stderr).toBe(1);
  const report = JSON.parse(over.stdout);
  expect(report.checks[0].exceeded).toEqual(["ABSTENTION_RATE"]);
  expect(report.accuracy.policies[0].total).toMatchObject({
    held_positive: 1,
    held_negative: 17,
    decided: 18,
    fp: 0,
    fn: 0,
  });
  c.rules[0].max_abstention_bp = 5000;
  const held = c.check();
  expect(held.status, held.stderr).toBe(3);
  expect(JSON.parse(held.stdout)).toMatchObject({
    status: "INSUFFICIENT",
    checks: [{ exceeded: [] }],
    links: [{ unknown: ["OBSERVATION_HELD"] }, { status: "MATCH" }],
  });
});

it("cohort rejects a case selected by truth but absent from the authoritative inbox", () => {
  const c = labeledCohort(2);
  const pin = c.seal();
  renameSync(join(inbox, "hidden-1"), join(dir, "outside-inbox"));
  cohortError(pin, "INBOX_MISSING");
  renameSync(join(dir, "outside-inbox"), join(inbox, "changed-name"));
  const ok = run(cohortMode, pin);
  expect(ok.status, ok.stderr).toBe(0);
  expect(ok.stdout).not.toContain("changed-name");
});

it("cohort rejects a reused raw file even when policy and trust files are different", () => {
  const c = labeledCohort(2, false, (f) => {
    if (f.trials[0].window[0] !== 101000) return;
    write("after.service.csv", "timestamp_ms,ok,latency_ms\n120004,1,300");
    f.trials[1].sources.service.sha256 = hash(read("after.service.csv"));
  }, true);
  cohortError(c.seal(), "REUSED_OBSERVATION");
});

it("scores independent criterion labels per policy, separating FP, FN and missing truth", () => {
  const f = benchmark();
  f.sample.labels.before.latency = "WITHIN";
  f.sample.labels.after.latency = "OUTSIDE";
  f.sample.labels.followup.cpu = "UNKNOWN";
  const pin = f.seal();
  const report = evaluate(pin, 1);
  expect(report).toMatchObject({
    kind: "offline_accuracy_v1",
    dataset: "OBSERVATION",
    scope: "CRITERIA_ONLY",
    benchmark_sha256: pin,
    defense_verdict: null,
    truth_sha256: hash(read("truth.json")),
    status: "DISAGREEMENT",
  });
  expect(report.policies).toHaveLength(1);
  const [bucket] = report.policies;
  expect(bucket.policy_sha256).toBe(f.trust.policy_sha256);
  expect(bucket.total).toMatchObject({
    total: 18,
    known: 17,
    unknown_truth: 1,
    tp: 0,
    tn: 15,
    fp: 1,
    fn: 1,
    withheld: 0,
  });
  expect(bucket.metrics.latency).toMatchObject({
    total: 3,
    fp: 1,
    fn: 1,
    tn: 1,
    tp: 0,
    false_positive_rate: { numerator: 1, denominator: 2, bp: 5000 },
    false_negative_rate: { numerator: 1, denominator: 1, bp: 10000 },
  });
  expect(bucket.metrics.cpu.false_negative_rate).toEqual({
    numerator: 0,
    denominator: 0,
    bp: null,
  });
  expect(report.cases[0].outcomes.before.latency).toBe("FP");
  expect(report.cases[0].outcomes.after.latency).toBe("FN");
  expect(report.cases[0].outcomes.followup.cpu).toBe("NO_TRUTH");
  expect(JSON.stringify(report)).not.toContain(target.device_sha256);
  expect(JSON.stringify(report)).not.toContain("CHG-72");
  expect(evaluate(pin, 1)).toEqual(report);
});

it("keeps denominator-free rates null and ignores labels that are explicitly unknown", () => {
  const f = benchmark();
  const complete = evaluate(f.seal(), 0);
  expect(complete.policies[0].total).toMatchObject({ tp: 1, tn: 17, coverage: { bp: 10000 } });
  for (const labels of Object.values(f.sample.labels)) {
    for (const metric of Object.keys(labels) as (keyof typeof labels)[]) labels[metric] = "UNKNOWN";
  }
  const report = evaluate(f.enroll(), 3);
  expect(report).toMatchObject({ incomplete: true, status: "INCOMPLETE" });
  expect(report.policies[0].total).toMatchObject({
    unknown_truth: 18,
    known: 0,
    withheld: 0,
    decided: 0,
    tp: 0,
    tn: 0,
    fp: 0,
    fn: 0,
    coverage: { bp: null },
    abstention_rate: { bp: null },
    agreement_rate: { bp: null },
  });
});

it("exposes positive and negative holds without counting abstention as agreement", () => {
  const f = benchmark();
  f.trials[2].sources.service.missed = 1;
  const report = evaluate(f.seal(), 3);
  expect(report.policies[0].metrics.latency).toMatchObject({
    tp: 0,
    tn: 0,
    fp: 0,
    fn: 0,
    held_positive: 1,
    held_negative: 2,
    withheld: 3,
    known: 3,
    decided: 0,
    coverage: { bp: 0 },
    false_positive_rate: { bp: null },
    false_negative_rate: { bp: null },
    abstention_rate: { bp: 10000 },
  });
  expect(report.cases[0].blockers).toContain("followup:service:LOSS");
});

it("counts missing detections as withheld rather than within or missed violations", () => {
  const f = benchmark();
  write("after.events.csv", "timestamp_ms,event\n120003,BLOCK");
  f.trials[1].sources.events.sha256 = hash(read("after.events.csv"));
  f.sample.labels.after.detection = "OUTSIDE";
  const report = evaluate(f.seal(), 3);
  expect(report.policies[0].metrics.detection).toMatchObject({
    tn: 2,
    fn: 0,
    held_positive: 1,
    coverage: { numerator: 2, denominator: 3, bp: 6666 },
  });
  expect(report.policies[0].metrics.latency.tp).toBe(1);
});

it("requires a third, independently pinned signature and no unbound fields", () => {
  const f = benchmark();
  evaluate(f.seal(collector), 2);
  evaluate(f.seal(historian), 2);
  const pin = f.seal();
  evaluate(hash("substitute"), 2);
  expect(run("--score-diagnostics").status).toBe(2);
  write("truth.sig", Buffer.alloc(64));
  evaluate(pin, 2);
  f.enroll();
  write("truth.json", read("truth.json").toString() + " ");
  evaluate(pin, 2);
  f.sample.labels.followup.latency = "NO_LABEL";
  evaluate(f.enroll(), 2);
  f.sample.labels.followup.latency = "WITHIN";
  f.sample.policy_sha256 = hash("different policy");
  evaluate(f.enroll(), 2);
  f.sample.policy_sha256 = f.trust.policy_sha256;
  Object.assign(f.sample, { path: "unexpected" });
  evaluate(f.enroll(), 2);
});

it("never mixes synthetic and observation modes or turns synthetic trust into an operational pass", () => {
  const f = benchmark(true);
  const pin = f.seal();
  evaluate(pin, 2);
  const report = evaluate(pin, 0, true);
  expect(report).toMatchObject({
    dataset: "SYNTHETIC",
    scope: "SYNTHETIC_REGRESSION_ONLY",
    defense_verdict: null,
  });
  expect(report.cases[0].blockers).toEqual(["SYNTHETIC"]);
  f.ledger.transitions = 2;
  expect(evaluate(f.seal(), 3, true).policies[0].total.withheld).toBe(18);
  const genuineMode = benchmark();
  evaluate(genuineMode.seal(), 2, true);
});

it("reports separate policy denominators and no partial output for late corruption", () => {
  const a = benchmark();
  a.seal();
  const b = benchmark(false, 1, "Other");
  b.seal(assessor, "case-002");
  b.sample.labels.followup.cpu = "OUTSIDE";
  a.truth.cases.push(b.sample);
  const pin = a.enroll();
  const report = evaluate(pin, 1);
  expect(report.policies).toHaveLength(2);
  expect(report.policies[0].total).toMatchObject({ known: 18, fn: 0 });
  expect(report.policies[1].total).toMatchObject({ known: 18, fn: 1 });
  write("case-002/ledger.sig", Buffer.alloc(64));
  evaluate(pin, 2);
});

it("combines one policy once per independent sample and rejects reused observations", () => {
  const a = benchmark();
  a.seal();
  const b = benchmark(false, 1);
  b.seal(assessor, "case-002");
  a.truth.cases.push(b.sample);
  const report = evaluate(a.enroll(), 0);
  expect(report.policies).toHaveLength(1);
  expect(report.policies[0].total).toMatchObject({ known: 36, tp: 2, tn: 34 });
  b.trials[1].sources.service.sha256 = a.trials[1].sources.service.sha256;
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120004,1,300");
  b.seal(assessor, "case-002");
  evaluate(a.enroll(), 2);
  a.truth.cases[1] = a.sample;
  evaluate(a.enroll(), 2);
  a.truth.cases = [];
  evaluate(a.enroll(), 2);
  a.truth.cases = Array(17).fill(a.sample);
  evaluate(a.enroll(), 2);
});

it.each([
  ["before", 0, 12000],
  ["after", 1, 12000],
  ["followup", 2, 3200],
] as const)("withholds a non-monotone interior egress sample in %s", (phase, i, micros) => {
  const f = benchmark();
  const file = `${phase}.egress.pcap`;
  const raw = read(file);
  // Preserve both endpoints and the packet comparison keys; change just the second timestamp.
  const second = 24 + 16 + raw.readUInt32LE(24 + 8);
  expect(raw.readUInt32LE(second + 4)).toBe(1200);
  raw.writeUInt32LE(micros, second + 4);
  write(file, raw);
  f.trials[i].sources.egress.sha256 = hash(raw);
  if (phase === "before") {
    const change = run("--record-change", "CHG-72", String(applied), "latency");
    expect(change.status).toBe(0);
    write("change.json", change.stdout);
    f.ledger.change_sha256 = hash(read("change.json"));
    f.ledger.clock_proof_sha256 = calibration("ledger", f.ledger.change_sha256, 0, 200000);
  }
  const pin = f.seal();
  const original = run(mode, f.sample.trust_sha256);
  expect(original.status).toBe(3);
  expect(JSON.parse(original.stdout).trials[2].followUp.blockers).toContain("EGRESS_WINDOW");
  const report = evaluate(pin, 3);
  expect(report.status).toBe("INCOMPLETE");
  expect(report.cases[0].blockers).toContain("EGRESS_WINDOW");
  expect(report.policies[0].total).toMatchObject({ withheld: 18, decided: 0 });
});

it("does not withhold valid single-window scores solely for a different probe cadence", () => {
  const f = benchmark();
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120004,1,300\n120007,1,300");
  f.trials[1].sources.service.sha256 = hash(read("after.service.csv"));
  const pin = f.seal();
  expect(run(mode, f.sample.trust_sha256).status).toBe(3);
  expect(evaluate(pin, 0).policies[0].total.decided).toBe(18);
});

it("rejects a truth reference pointing at its own trust manifest", () => {
  const f = benchmark();
  f.seal();
  f.sample.reference_sha256 = f.sample.trust_sha256;
  evaluate(f.enroll(), 2);
});

it.each(["reference_sha256", "run_sha256", "evidence_sha256"] as const)(
  "rejects an independent cross-case duplicate of %s",
  (key) => {
    const a = benchmark();
    a.seal();
    const b = benchmark(false, 1);
    if (key === "reference_sha256") b.sample[key] = a.sample[key];
    else {
      b.trials[1][key] = a.trials[1][key];
      b.trust.runs[1][key] = a.trials[1][key];
      if (key === "run_sha256")
        b.trials[1].clock_proof_sha256 = calibration("after", b.trials[1][key], 0);
    }
    b.seal(assessor, "case-002");
    expect(run(mode, b.sample.trust_sha256).status).toBe(0);
    a.truth.cases.push(b.sample);
    evaluate(a.enroll(), 2);
  },
);

it("holds a partial capture basis even when the comparable packets alone agree", () => {
  const f = benchmark();
  const raw = read("after.egress.pcap");
  // Non-IPv4 record: the comparison can still count other packets, but not the full sample.
  raw.writeUInt16BE(0x0806, 24 + 16 + 12);
  write("after.egress.pcap", raw);
  f.trials[1].sources.egress.sha256 = hash(raw);
  const report = evaluate(f.seal(), 3);
  expect(report.cases[0].blockers).toContain("after:CAPTURE_BASIS");
  expect(report.policies[0].total.withheld).toBe(18);
});

it("requires a complete truth matrix and rejects symlink substitution for a case", () => {
  const f = benchmark();
  f.seal();
  const labels = f.sample.labels.after;
  Reflect.deleteProperty(labels, "cpu");
  evaluate(f.enroll(), 2);
  labels.cpu = "WITHIN";
  const pin = f.enroll();
  const dest = join(dir, "case-001");
  const real = join(dir, "real-case");
  renameSync(dest, real);
  try {
    symlinkSync(real, dest, "dir");
    evaluate(pin, 2);
  } finally {
    unlinkSync(dest);
    renameSync(real, dest);
  }
});
