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
const safeUrlSchemes = new Set(["http", "https"]);
const credentialFragments = [
  "apikey", "authorization", "bearer", "cookie", "credential", "password",
  "passwd", "privatekey", "secret", "webhook",
];
const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function credentialKey(key: string) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return credentialFragments.some(fragment => normalized.includes(fragment)) ||
    normalized === "token" || normalized.endsWith("token");
}

function absolutePath(value: string) {
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const previous = index === 0 ? "" : value[index - 1];
    if (index > 0 && (/[A-Za-z0-9]/.test(previous) || "._-/\\".includes(previous))) continue;
    if (value[index] === "/") {
      if (previous === ":" && value.slice(index, index + 2) === "//") {
        const scheme = /([A-Za-z][A-Za-z0-9+.-]*):$/.exec(value.slice(0, index));
        if (scheme && safeUrlSchemes.has(scheme[1].toLowerCase())) {
          try {
            const candidate = value.slice(scheme.index).split(/\s/, 1)[0];
            const parsed = new URL(candidate);
            if (!candidate.toLowerCase().startsWith(`${parsed.protocol.toLowerCase()}///`) &&
              safeUrlSchemes.has(parsed.protocol.slice(0, -1).toLowerCase()) && parsed.hostname)
              continue;
          } catch { /* malformed URL is a path hit */ }
        }
      }
      return true;
    }
    if (value[index] === "\\" || /^[A-Za-z]:[\\/]/.test(value.slice(index)))
      return true;
  }
  return false;
}

export function parseJsonExact(raw: string): unknown {
  let index = 0;
  const whitespace = () => {
    while ([" ", "\t", "\r", "\n"].includes(raw[index] ?? "")) index += 1;
  };
  const string = () => {
    const start = index++;
    while (index < raw.length) {
      if (raw[index] === "\\") index += 2;
      else if (raw[index++] === '"') return JSON.parse(raw.slice(start, index)) as string;
    }
    throw new Error("invalid JSON string");
  };
  const value = (): unknown => {
    whitespace();
    if (raw[index] === '"') return string();
    if (raw[index] === "{") {
      index += 1;
      const result: Record<string, unknown> = {};
      const seen = new Set<string>();
      whitespace();
      if (raw[index] === "}") { index += 1; return result; }
      while (true) {
        whitespace();
        assert.equal(raw[index], '"');
        const key = string();
        assert(!seen.has(key));
        seen.add(key);
        whitespace();
        assert.equal(raw[index++], ":");
        Object.defineProperty(result, key, {
          value: value(), enumerable: true, configurable: true, writable: true,
        });
        whitespace();
        if (raw[index] === "}") { index += 1; return result; }
        assert.equal(raw[index++], ",");
      }
    }
    if (raw[index] === "[") {
      index += 1;
      const result: unknown[] = [];
      whitespace();
      if (raw[index] === "]") { index += 1; return result; }
      while (true) {
        result.push(value());
        whitespace();
        if (raw[index] === "]") { index += 1; return result; }
        assert.equal(raw[index++], ",");
      }
    }
    const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(raw.slice(index));
    assert(match);
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+|[eE])/.test(match[0]))
      throw new Error("non-integer JSON number");
    index += match[0].length;
    const parsed = JSON.parse(match[0]) as unknown;
    if (typeof parsed === "number" && !Number.isSafeInteger(parsed))
      throw new Error("unsafe JSON integer");
    return parsed;
  };
  const parsed = value();
  whitespace();
  assert.equal(index, raw.length);
  return parsed;
}

function validateRunIds(value: unknown) {
  if (Array.isArray(value)) {
    for (const item of value) validateRunIds(item);
  } else if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("run_id" in record) assert(typeof record.run_id === "string" && uuid4.test(record.run_id));
    if (record.run !== null && typeof record.run === "object" && !Array.isArray(record.run)) {
      const run = record.run as Record<string, unknown>;
      if ("id" in run) assert(typeof run.id === "string" && uuid4.test(run.id));
    }
    if (Array.isArray(record.items)) {
      for (const item of record.items) {
        if (item !== null && typeof item === "object" && !Array.isArray(item) && "id" in item) {
          const id = (item as Record<string, unknown>).id;
          assert(typeof id === "string" && uuid4.test(id));
        }
      }
    }
    for (const item of Object.values(record)) validateRunIds(item);
  }
}

function validatePortable(value: unknown) {
  if (Array.isArray(value)) {
    for (const item of value) validatePortable(item);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assert(!forbiddenPortableKeys.has(key));
      assert(!credentialKey(key));
      assert(!absolutePath(key));
      validatePortable(key);
      validatePortable(item);
    }
  } else if (typeof value === "string") {
    if (["{", "["].includes(value.trimStart()[0] ?? "")) {
      validatePortable(parseJsonExact(value));
      return;
    }
    assert(!forbiddenPortableText.some(fragment => value.includes(fragment)));
    assert(!absolutePath(value));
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
  const report = object(proof.report), terminal = object(parseJsonExact(value.cases[10].raw));
  const terminalRun = object(terminal.run);
  const artifacts = object(proof.artifacts);
  keys(artifacts, ["captured-wire.json", "result.json"]);
  for (const [name, parsed] of [["captured-wire.json", value.cases.slice(0, 12)],
    ["result.json", report]] as const) {
    const artifact = object(artifacts[name]);
    keys(artifact, ["raw", "sha256"]);
    assert(typeof artifact.raw === "string");
    assert.equal(createHash("sha256").update(Buffer.from(artifact.raw, "utf8")).digest("hex"),
      artifact.sha256);
    assert.deepEqual(parseJsonExact(artifact.raw), parsed);
  }
  assert.equal(report.kind, "REAL_PRIVATE_PG_ASGI_HTTP_SEPARATE_ONESHOT_WORKER");
  assert.equal(report.state, "SUCCEEDED");
  assert.equal(report.attempt, 1);
  assert(typeof report.run_id === "string" && uuid4.test(report.run_id));
  assert.equal(report.run_id, terminalRun.id);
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
  assert(typeof binding.report_run_id === "string" && uuid4.test(binding.report_run_id));
  assert(typeof binding.terminal_run_id === "string" && uuid4.test(binding.terminal_run_id));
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
    const parsed = parseJsonExact(row.raw);
    validatePortable(parsed);
    validateRunIds(parsed);
  }
  for (const row of value.cases.slice(0, 12)) {
    assert.equal(row.expected, "ACCEPT");
    assert.equal(row.provenance, "RECORDED_ASGI_HTTP");
  }
  validateProof(value, sources);
  validatePortable(value);
  return value.cases;
}
