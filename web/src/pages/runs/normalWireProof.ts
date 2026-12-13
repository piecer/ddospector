import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Context } from "./client";

export type NormalWireRow = {
  label: string;
  raw: string;
  sha256: string;
  context: Context;
  expected: "ACCEPT" | "REJECT";
  provenance: "RECORDED_ASGI_HTTP" | "SYNTHETIC_CONSUMER_NEGATIVE";
};
export type NormalWireFixture = {
  schema_version: number;
  scope: string;
  producer_source_sha256: Record<string, string>;
  origin: unknown;
  proof: unknown;
  cases: NormalWireRow[];
};

const object = (value: unknown): Record<string, unknown> => {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
};
const keys = (value: object, expected: string[]) =>
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
const workerExits: Record<string, number> = {
  selected: 0, repeat: 69, "previous-attempt": 69, "unresolved-lease": 69,
};
const normalWireScope = "Current real private PostgreSQL/separate-worker ASGI HTTP capture; " +
  "portable logical proof projection and 39 unchanged historical synthetic negatives. " +
  "Not TCP/DUT/W2 acceptance.";
const forbiddenPortableKeys = new Set([
  "at_ns", "boot_id", "cid", "cwd", "daemon_root", "directory", "environment",
  "exe", "inode", "owner_process", "pid", "socket", "start_ticks",
]);
const forbiddenPortableText = [
  "/home/", "/home1/", "/Users/", "/tmp/", "/usr/bin/", "/var/run/",
  ".hermes/", "ddospector-evidence",
];

function validatePortable(value: unknown) {
  if (Array.isArray(value)) {
    for (const item of value) validatePortable(item);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assert(!forbiddenPortableKeys.has(key));
      validatePortable(item);
    }
  } else if (typeof value === "string") {
    assert(!forbiddenPortableText.some(fragment => value.includes(fragment)));
  }
}

function validateModules(
  raw: unknown,
  sources: Record<string, string>,
  required: string[],
) {
  const modules = object(raw);
  for (const name of required) assert(Object.hasOwn(modules, name));
  for (const [name, rawModule] of Object.entries(modules)) {
    const module = object(rawModule);
    keys(module, ["path", "sha256"]);
    assert.equal(typeof module.path, "string");
    assert.equal(module.sha256, sources[module.path as string]);
    const stem = `src/${name.replaceAll(".", "/")}`;
    assert((name === "scenario_producer" ? ["tests/api/scenario_producer.py"] :
      [`${stem}.py`, `${stem}/__init__.py`]).includes(module.path as string));
  }
}

function validateProof(value: NormalWireFixture, sources: Record<string, string>) {
  const origin = object(value.origin);
  keys(origin, ["transport", "legacy_sha256", "probe", "proof"]);
  assert.equal(origin.transport, "IN_PROCESS_ASGI_HTTP");
  assert.equal(origin.legacy_sha256,
    "e3ee5b76d6a180d3a6d61462174c695989c444adc2f4bdb9c11a94d0aca47922");
  assert.equal(origin.probe, "tests/runs/phase1_probe.py");
  assert.equal(origin.proof, "PORTABLE_LOGICAL_PROJECTION");
  const proof = object(value.proof);
  keys(proof, ["projection", "raw_capture_sha256", "report", "artifacts"]);
  assert(typeof proof.raw_capture_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(proof.raw_capture_sha256));
  const report = object(proof.report), terminal = JSON.parse(value.cases[10].raw);
  const artifacts = object(proof.artifacts);
  keys(artifacts, ["captured-wire.json", "result.json"]);
  for (const [name, parsed] of [["captured-wire.json", value.cases.slice(0, 12)],
    ["result.json", report]] as const) {
    const artifact = object(artifacts[name]);
    keys(artifact, ["raw", "sha256"]);
    assert(typeof artifact.raw === "string");
    assert.equal(createHash("sha256").update(Buffer.from(artifact.raw, "utf8")).digest("hex"),
      artifact.sha256);
    assert.deepEqual(JSON.parse(artifact.raw), parsed);
  }
  assert.equal(report.kind, "REAL_PRIVATE_PG_ASGI_HTTP_SEPARATE_ONESHOT_WORKER");
  assert.equal(report.state, "SUCCEEDED");
  assert.equal(report.attempt, 1);
  assert.equal(report.run_id, terminal.run.id);
  assert.deepEqual(report.detail, terminal);
  for (const key of ["other_run_untouched", "repeat_refused", "stored_result_matches_http"])
    assert.equal(report[key], true);
  assert.equal(report.previous_attempt_refused, "VALID_SQL_SEEDED_REQUEUED_FIXTURE");
  assert.equal(report.unresolved_lease_refused, "REAL_CLAIM_WITHOUT_COMPUTATION");
  assert.deepEqual(report.source, Object.fromEntries(Object.entries(sources)
    .filter(([path]) => path.startsWith("src/") && path.endsWith(".py"))));
  const projection = object(proof.projection);
  keys(projection, ["probe", "workers", "native", "postgres", "report_run_binding"]);
  const probe = object(projection.probe);
  keys(probe, ["command", "exit", "retired", "modules"]);
  assert.deepEqual(probe.command,
    ["python", "tests/runs/phase1_probe.py", "capture/handoff.json"]);
  assert.equal(probe.exit, 0);
  assert.equal(probe.retired, true);
  validateModules(probe.modules, sources, ["aiddos.api.app", "scenario_producer"]);
  const workers = object(projection.workers);
  keys(workers, Object.keys(workerExits));
  for (const [role, code] of Object.entries(workerExits)) {
    const worker = object(workers[role]);
    keys(worker, ["command", "run_binding", "code", "timed_out", "absent", "modules"]);
    const reportRun = role === "selected" || role === "repeat";
    assert.deepEqual(worker.command,
      ["python", "-m", "ddospector.runs.worker", "--run-id",
        reportRun ? "report-run" : "independent-run"]);
    assert.equal(worker.run_binding, reportRun ? "REPORT_RUN" : "OTHER_RUN");
    assert.equal(worker.code, code);
    assert.equal(worker.timed_out, false);
    assert.equal(worker.absent, true);
    validateModules(worker.modules, sources, ["aiddos.runs.worker", "aiddos.runs.offline"]);
  }
  assert.deepEqual(projection.native, {
    clean: true,
    processes: ["probe", "selected", "repeat", "previous-attempt", "unresolved-lease"],
    distinct_processes: 5,
    remaining: [],
    remaining_direct_children: [],
    signals: [],
    errors: [],
    pidfds_closed: true,
  });
  assert.deepEqual(projection.postgres, {
    state: "CLEAN",
    backend: "docker",
    image: "postgres:16.6-alpine3.21",
    image_id: "sha256:1d04b9ba1d4996401f2552b51beda8187f175c0645c091e4781134fc9c9a3eef",
    container: "postgres",
    volume: "postgres-data",
    network_mode: "none",
    port_bindings: {},
    container_absent: true,
    volume_absent: true,
  });
  const binding = object(projection.report_run_binding);
  keys(binding, ["report_run_id", "terminal_run_id"]);
  assert.equal(binding.report_run_id, report.run_id);
  assert.equal(binding.terminal_run_id, report.run_id);
}

export function validateNormalWire(
  value: NormalWireFixture,
  legacy: { cases: NormalWireRow[] },
  sources: Record<string, string>,
): NormalWireRow[] {
  keys(value, ["schema_version", "scope", "producer_source_sha256", "origin", "proof", "cases"]);
  assert.equal(value.schema_version, 3);
  assert.equal(value.scope, normalWireScope);
  assert.deepEqual(value.producer_source_sha256, sources, "Producer source inventory changed");
  assert.equal(value.cases.length, 51);
  assert.equal(value.cases.filter(r => r.provenance === "RECORDED_ASGI_HTTP").length, 12);
  assert.equal(new Set(value.cases.map(r => r.label)).size, 51);
  assert.deepEqual(value.cases.slice(0, 12).map(r => r.label), [
    "list-0", "create-1", "detail-2", "events-3", "cancel-4", "events-5",
    "request-6", "list-7", "detail-8", "events-9", "detail-10", "events-11",
  ]);
  assert.deepEqual(value.cases.slice(12),
    legacy.cases.filter(r => r.provenance === "SYNTHETIC_CONSUMER_NEGATIVE"));
  for (const row of value.cases) {
    keys(row, ["label", "raw", "sha256", "context", "expected", "provenance"]);
    assert.equal(createHash("sha256").update(Buffer.from(row.raw, "utf8")).digest("hex"), row.sha256);
  }
  for (const row of value.cases.slice(0, 12)) {
    assert.equal(row.expected, "ACCEPT");
    assert.equal(row.provenance, "RECORDED_ASGI_HTTP");
  }
  validateProof(value, sources);
  validatePortable(value);
  return value.cases;
}
