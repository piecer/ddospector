// Local protocol tests: all observations and authorities are synthetic and disposable.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { defaults } from "./pages/runs/telemetry";

const dir = mkdtempSync(join(tmpdir(), "diagnosis-trust-"));
const cli = join(dir, "diagnose.mjs");
const read = (file: string) => readFileSync(join(dir, file));
const write = (file: string, value: string | Buffer) => writeFileSync(join(dir, file), value);
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const run = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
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

function fixture() {
  const policy = {
    name: "Local",
    version: 1,
    range: { minimum: 95, maximum: 100 },
    limits: defaults,
  };
  write("policy.json", JSON.stringify(policy));
  const policy_sha256 = hash(read("policy.json"));
  const trials = phases.map((phase, i) => {
    const at = 100 + i * 20;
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
      run_sha256: hash(`run-${i}`),
      snapshot_sha256: hash(`snapshot-${i}`),
      evidence_sha256: hash(`bundle-${i}`),
      config_sha256: hash(i === 0 ? "old" : "new"),
      window: [start, start + 9],
      clock_error_ms: 0 as number | null,
      clock_proof_sha256: calibration(phase, hash(`run-${i}`), 0) as string | null,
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
    coverage: [99000, 141000],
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
  return { collection, trials, trust, ledger, seal };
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
