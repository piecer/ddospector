// Capture metadata is evidence, never a source of arbitrary filesystem paths.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "../src/pages/runs/client";
import type { Row, Sample } from "./fixtures/runs-client";
import { controls } from "./runs-client-controls";

const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function file(path: string) {
  assert.equal(realpathSync(path), path);
  return readFileSync(path);
}

export function vectors(root: string, directory: string) {
  const entries = JSON.parse(file(join(directory, "wire.json")).toString()) as Array<{
    label: string; folder: string; file: string; sha256: string; context: Context; expected: string; origin: string;
  }>;
  const rows: Row[] = [];
  const bodies = new Map<string, Buffer>();
  const sequence = new Map<string, number>();
  const handoff = JSON.parse(file(join(directory, "handoff.json")).toString());
  assert.equal(handoff.root, root);
  assert.equal(handoff.output, directory);
  assert.equal(handoff.case, "client-wire");
  const source = handoff.source;
  const inputs = [
    ...readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
      .filter(n => n.endsWith(".py")).map(n => `src/${n}`),
    "src/aiddos/runs/migrations/001_offline_runs.sql", "tests/api/scenario_producer.py", "tools/s02_harness.py",
    ...["offline_fixtures", "offline_probe", "offline_client_probe", "test_offline_client_wire",
      "offline_replay_probe", "offline_manifest_probe", "manifest_cases", "http_producer_probe",
      "http_atomic_probe", "http_state_probe", "http_terminal_probe", "offline_durability_probe",
      "lease_recovery_probe", "phase1_probe"].map(n => `tests/runs/${n}.py`),
  ];
  assert.deepEqual(Object.keys(source).sort(), inputs.sort());
  for (const name of inputs) assert.equal(hash(file(join(root, name))), source[name]);
  const launch = JSON.parse(file(join(directory, "launch.json")).toString());
  const result = JSON.parse(file(join(directory, "result.json")).toString());
  assert.ok(launch.actual_exit === 0 && launch.timed_out === false && result.unowned_denied);
  assert.equal(result.client_wire.entry_count, entries.length);
  assert.equal(result.client_wire.worker_exit, 0);
  const timelines = ["queued", "cancelled", "failed", "timed-out", "running", "requeued", "pending"];
  assert.equal(entries.length, 274 + timelines.length);
  for (const entry of entries) {
    assert.match(entry.folder, /^(client-wire-(api|unavailable|config)|uncertain-ack)$/);
    const corpus = join(directory, "producer-corpus", entry.folder);
    const number = (sequence.get(entry.folder) ?? 1) + 1;
    sequence.set(entry.folder, number);
    assert.equal(entry.file, String(number).padStart(4, "0"));
    const raw = file(join(corpus, entry.file + ".body"));
    const meta = JSON.parse(file(join(corpus, entry.file + ".json")).toString());
    assert.equal(meta.kind, "ACTUAL_REAL_ROUTER_HTTP_BYTES");
    assert.deepEqual(meta.source, source);
    assert.equal(entry.origin, meta.provenance);
    assert.equal(hash(raw), meta.body_sha256);
    assert.equal(hash(raw), entry.sha256);
    assert.equal(meta.status, entry.context.status);
    assert.equal(meta.method, entry.context.method);
    const { kind, id } = entry.context;
    const base = "/api/v1/offline-runs";
    const suffix = kind === "request" ? `/by-request/${id}` : kind === "create" || kind === "list"
      ? "" : `/${id}` + (kind === "detail" ? "" : `/${kind}`);
    assert.equal(meta.path, base + suffix);
    assert.equal(meta.headers["cache-control"], "no-store");
    assert.equal(meta.headers["content-type"], "application/json");
    assert.equal(Number(meta.headers["content-length"]), raw.length);
    assert.ok(!bodies.has(entry.label));
    bodies.set(entry.label, raw);
    rows.push({ label: `http:${entry.label}`, sha256: hash(raw), expected: entry.expected,
      context: entry.context, base64: raw.toString("base64") });
  }
  const body = (label: string) => JSON.parse(bodies.get(label)!.toString());
  for (const label of timelines) {
    const page = body("history-" + label), { run } = body(label);
    assert.equal(page.run_id, run.id);
    assert.equal(page.items.length, run.event_count);
    assert.equal(page.items.at(-1).state, run.state);
  }
  const sample = { queued: body("queued"), terminal: body("terminal"),
    other: body("other"), running: body("running"), requeued: body("requeued"),
    pending: body("pending"), stale: body("stale-list") } satisfies Sample;
  const receipt = (stage: string) => file(join(directory, stage + ".receipt")).toString();
  const receipts = { initial: receipt("initial"), queued: receipt("queued"), terminal: receipt("terminal") };
  assert.equal(body("denied").code, "LIVE_NOT_AVAILABLE");
  assert.equal(body("bad-source").code, "SCENARIO_STATE_CORRUPT");
  assert.equal(body("unreadable-source").code, "SCENARIO_STATE_UNAVAILABLE");
  for (const label of ["by-request", "replay", "sticky"])
    assert.deepEqual(bodies.get(label), bodies.get("terminal"));
  assert.deepEqual(sample.queued.snapshot, sample.terminal.snapshot);
  for (const [key, value] of Object.entries({ request: JSON.parse(receipts.initial).request,
    snapshot: sample.terminal.snapshot, result: sample.terminal.result }))
    assert.equal(file(join(directory, `stored.${key}`)).toString(), JSON.stringify(value));
  const digests = JSON.parse(file(join(directory, "synthetic-digests.json")).toString());
  assert.deepEqual(digests.control, body("sql-control"));
  const synthetic = controls(sample, receipts, rows, digests);
  rows.push(...synthetic.rows);
  // Replay the pinned corpus separately; these entries are not current captures.
  const legacy = join(root, "tests/fixtures/runs/parity");
  const manifest = file(join(legacy, "manifest.json"));
  assert.equal(hash(manifest), "acc596572800a936e7c319a3adcbe1cd6547f8968ca58c05757eb57cb69227c7");
  for (const row of JSON.parse(manifest.toString())) {
    assert.match(row.file, /^[0-9]{5}\.body$/);
    const raw = file(join(legacy, row.file));
    assert.equal(hash(raw), row.sha256);
    rows.push({ label: `frozen:${row.file}`, context: row.context, expected: row.expected,
      sha256: row.sha256, base64: raw.toString("base64") });
  }
  assert.equal(new Set(rows.map(r => r.label)).size, rows.length);
  return { rows, sample: { ...sample, ...synthetic.variants }, receipts };
}
