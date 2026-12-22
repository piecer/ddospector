// Synthetic negatives must start from the fresh bodies, never from a hand-written success.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Detail } from "../src/pages/runs/types";
import type { Context } from "../src/pages/runs/client";
import type { Row, Receipts, Sample } from "./fixtures/runs-client";

// Independent of the shipped JSON encoder; all objects in the contract have ASCII keys.
function encode(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
const sha = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex");
function seal(value: { digest: string }) {
  const content = { ...value } as Record<string, unknown>;
  delete content.digest;
  value.digest = sha(encode(content));
}
function link(d: Detail) {
  seal(d.snapshot.scenario);
  d.run.scenario_digest = d.snapshot.scenario.digest;
  seal(d.snapshot);
  d.run.snapshot_digest = d.snapshot.digest;
  if (d.result) {
    d.result.snapshot_digest = d.snapshot.digest;
    seal(d.result);
  }
  return d;
}

// Each required property is deleted, assigned a different primitive type and (when
// non-null) nulled. Extra keys are inserted on objects, including those in arrays.
function* faults(root: unknown) {
  function* walk(obj: unknown, parts: string[]): Generator<[string, string]> {
    if (obj === null || typeof obj !== "object") return;
    const name = parts.join(".") || "root";
    const mutate = (edit: (o: Record<string, unknown>) => void) => {
      const copy = structuredClone(root);
      let cursor = copy as Record<string, unknown>;
      for (const part of parts) cursor = cursor[part] as Record<string, unknown>;
      edit(cursor);
      return encode(copy);
    };
    if (!Array.isArray(obj)) yield [`unknown:${name}`, mutate(o => { o.unexpected = true; })];
    for (const [k, v] of Object.entries(obj)) {
      const path = [...parts, k];
      if (!Array.isArray(obj)) yield [`missing:${path.join(".")}`, mutate(o => { delete o[k]; })];
      yield [`type:${path.join(".")}`, mutate(o => { o[k] = typeof v === "boolean" ? 0 : true; })];
      // Nullable checkpoints and optional resource controls may legitimately be absent.
      if (v !== null && k !== "checkpoint" && !["max_sessions", "max_cpu_pct", "max_memory_pct"].includes(k))
        yield [`null:${path.join(".")}`, mutate(o => { o[k] = null; })];
      yield* walk(v, path);
    }
  }
  yield* walk(root, []);
}

export function controls(sample: Sample, receipts: Receipts, actual: Row[], digests: Record<string, Detail>) {
  const rows: Row[] = [];
  const add = (label: string, context: Context | null, input: string | Buffer, expected = "REJECT") => {
    const bytes = Buffer.from(input);
    rows.push({ label, context, sha256: sha(bytes), base64: bytes.toString("base64"), expected });
  };
  const get = (name: string) => actual.find(r => r.label === "http:" + name)!;
  for (const [name, max] of [["terminal", 32768], ["final-list", 131072], ["history", 16384], ["missing", 1024]] as const) {
    const { context, base64, expected } = get(name);
    const raw = Buffer.from(base64, "base64");
    const exact = Buffer.concat([raw, Buffer.alloc(max - raw.length, 32)]);
    add(`boundary:${name}:exact`, context, exact, expected);
    add(`boundary:${name}:plus`, context, Buffer.concat([exact, Buffer.from(" ")]));
    for (const [id, text] of faults(JSON.parse(raw.toString()))) add(`mutated:${name}:${id}`, context, text);
  }
  for (const row of actual) {
    const { context, label } = row;
    assert.ok(context);
    const raw = Buffer.from(row.base64, "base64");
    add(`status:${label}`, { ...context, status: context.status >= 400 ? 200 : 201 }, raw);
    if (row.expected !== "ACCEPT") {
      const err = JSON.parse(raw.toString());
      add(`status-code:${label}`, { ...context, status: context.status === 409 ? 404 : 409 }, raw);
      add(`message:${label}`, context, encode({ ...err, message: err.message + "!" }));
    } else {
      add(`method:${label}`, { ...context, method: context.method === "POST" ? "GET" : "POST" }, raw);
    }
  }
  const detail = get("terminal").context!;
  // Compare the synthetic input to each real SQL-backed rejection. Only the
  // selected digest or link may be stale; never turn a 503 into a native 200.
  for (const fault of ["record", "record-link", "snapshot", "snapshot-link", "result", "result-link"]) {
    const d = digests[fault];
    const reply = get("sql-" + fault);
    assert.equal(reply.expected, "RUN_STATE_CORRUPT");
    assert.equal(reply.context!.id, d.run.id);
    const fixed = link(structuredClone(d));
    const mismatches = {
      record: fixed.snapshot.scenario.digest !== d.snapshot.scenario.digest,
      "record-link": d.snapshot.scenario.digest !== d.run.scenario_digest,
      snapshot: false, "snapshot-link": d.snapshot.digest !== d.run.snapshot_digest,
      result: false, "result-link": d.result!.snapshot_digest !== d.snapshot.digest,
    };
    const snap = structuredClone(d.snapshot), result = structuredClone(d.result!);
    seal(snap);
    seal(result);
    mismatches.snapshot = snap.digest !== d.snapshot.digest;
    mismatches.result = result.digest !== d.result!.digest;
    assert.deepEqual(Object.keys(mismatches).filter(k => mismatches[k as keyof typeof mismatches]), [fault]);
    const context = { ...reply.context!, status: 200 };
    add(`digest:${fault}`, context, encode(d));
    add(`repaired:${fault}`, context, encode(fixed), "ACCEPT");
  }
  const stale = structuredClone(sample.queued);
  stale.snapshot.source_revision++;
  add("digest:queued-revision", get("queued").context, encode(stale));
  const late = structuredClone(sample.running);
  Object.assign(late.run, { state: "CANCELLED", event_count: 3, generation: 2,
    cancel_requested_at: late.run.started_at, updated_at: late.run.deadline_at, finished_at: late.run.deadline_at });
  add("time:missing-intent", get("running").context, encode(late));
  const delayed = JSON.parse(receipts.queued);
  delayed.request.request_id = late.run.request_id;
  delayed.request_digest = sha(encode(delayed.request));
  delayed.checkpoint.run = late.run;
  add("time:impossible-receipt", null, encode(delayed));
  late.run.event_count++;
  add("time:with-intent", get("running").context, encode(late), "ACCEPT");
  add("time:possible-receipt", null, encode(delayed), "ACCEPT");
  // Distinguish valid statuses for the same kind, not only an unknown status.
  for (const [name, status] of [["pending", 200], ["cancelled", 202], ["replay", 202],
    ["terminal", 202], ["by-request", 202], ["history", 202], ["final-list", 202]] as const) {
    const row = get(name);
    add(`wrong-state:${name}`, { ...row.context!, status }, Buffer.from(row.base64, "base64"));
  }
  for (const name of ["terminal", "by-request", "history", "sticky"]) {
    const row = get(name);
    add(`wrong-id:${name}`, { ...row.context!, id: sample.other.run.id }, Buffer.from(row.base64, "base64"));
  }
  const text = encode(sample.terminal);
  for (const [name, token] of Object.entries({
    negativeZero: "-0", float: "0.0", exponent: "0e0", huge: "9007199254740992", infinity: "Infinity",
    deep: "[".repeat(33) + "0" + "]".repeat(33), surrogate: '"\\ud800"',
  })) {
    const original = encode(sample.queued);
    const bad = original.replace('"attempt":0', '"attempt":' + token);
    assert.notEqual(bad, original);
    add(`lexical:${name}`, get("queued").context, bad);
  }
  add("lexical:utf8", detail, Buffer.concat([Buffer.from([255]), Buffer.from(text)]));
  add("lexical:bom", detail, "\ufeff" + text);
  add("lexical:duplicate", detail, '{"schema_version":1,' + text.slice(1));
  add("lexical:alias", detail, '{"schema_versi\\u006fn":1,' + text.slice(1));
  const invalid: Record<string, (d: Detail) => void> = {
    catalog: d => { d.snapshot.scenario.profile_snapshot.name.en = "X"; },
    target: d => { d.snapshot.scenario.target_snapshot.id = d.snapshot.scenario.sink_snapshot.id; },
    policy: d => { d.snapshot.scenario.definition.expected_action = "ALERT"; },
    profile: d => { d.snapshot.scenario.definition.protocol = "HTTP"; },
    budget: d => { d.snapshot.scenario.definition.traffic_budget.max_pps = 0; },
    evidence: d => { d.snapshot.scenario.definition.evidence_requirements = ["service_probe"]; },
    asset: d => { d.snapshot.scenario.definition.pcap_asset!.size_bytes = 0; },
    oversized: d => { d.snapshot.scenario.definition.objective += "a"; },
    revision: d => { d.snapshot.source_revision = 1; },
    snapshot: d => { d.run.scenario_version = 1; },
    result: d => { d.result!.declared_limits.traffic_budget.max_pps++; },
    checks: d => { d.result!.checks.reverse(); },
    availability: d => { Object.assign(d.result!.evidence_requirements[0], { availability: "INGESTED" }); },
    verdict: d => { Object.assign(d.result!, { defense_verdict: false }); },
    measurements: d => { Object.assign(d.result!, { measurements: 0 }); },
  };
  for (const [label, change] of Object.entries(invalid)) {
    const d = structuredClone(sample.terminal);
    change(d);
    add(`mutated:rehashed-${label}`, detail, encode(link(d)));
  }
  // These are self-consistent. The receipt or prior observation, not the parser,
  // must reject them. Keep record size fixed so size cannot mask a missing pin.
  const changed = structuredClone(sample.terminal);
  changed.snapshot.scenario.definition.objective = changed.snapshot.scenario.definition.objective.replace("😀", "😃");
  assert.notEqual(changed.snapshot.scenario.definition.objective, sample.terminal.snapshot.scenario.definition.objective);
  const revision = structuredClone(sample.terminal);
  revision.snapshot.source_revision++;
  const variants = { changed: link(changed), revision: link(revision) };
  for (const [label, d] of Object.entries(variants)) add(`self-consistent:${label}`, detail, encode(d), "ACCEPT");
  for (const [stage, raw] of Object.entries(receipts)) {
    add(`receipt:${stage}`, null, raw, "ACCEPT");
    add(`receipt:${stage}:noncanonical`, null, " " + raw);
    add(`receipt:${stage}:escaped`, null, raw.replace('"request"', '"reque\\u0073t"'));
    add(`receipt:${stage}:duplicate`, null, '{"schema_version":1,' + raw.slice(1));
  }
  for (const [label, raw] of faults(JSON.parse(receipts.terminal))) add(`receipt:${label}`, null, raw);
  for (const [label, raw] of faults(JSON.parse(receipts.queued))) add(`queued-receipt:${label}`, null, raw);
  const receipt = JSON.parse(receipts.terminal);
  for (const [label, value] of Object.entries({ schema_version: 2, request_digest: "0".repeat(64) }))
    add(`receipt:wrong:${label}`, null, encode({ ...receipt, [label]: value }));
  for (const [key, value] of Object.entries({ request_id: sample.other.run.request_id,
    scenario_id: sample.other.run.id, scenario_version: 1, mode: "LIVE", scenario_digest: "0".repeat(64) })) {
    const request = { ...receipt.request, [key]: value };
    add(`receipt:binding:${key}`, null, encode({ ...receipt, request, request_digest: sha(encode(request)) }));
  }
  for (const n of [2048, 2049]) add(`receipt:noncanonical-${n}`, null, receipts.initial.padEnd(n));
  return { rows, variants };
}
