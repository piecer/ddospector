// Execute the shipped CLI, not a test-only copy of the classifier.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { collect, defaults } from "./telemetry";
import { createHash } from "node:crypto";
import { append, createProject, encodeProject } from "./project";
import { compareCaptures } from "./capture";

const dir = mkdtempSync(join(tmpdir(), "observations-"));
const cli = join(dir, "review.mjs");
const policy = {
  name: "서비스",
  version: 1,
  range: { minimum: 95, maximum: 100 },
  limits: defaults,
};
const write = (name: string, bytes: string | Uint8Array) => writeFileSync(join(dir, name), bytes);
const run = () => spawnSync(process.execPath, [cli, "--pair"], { cwd: dir, encoding: "utf8" });
function capture(side: string, at: number) {
  const file = readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`);
  for (let pos = 24; pos < file.length; pos += 16 + file.readUInt32LE(pos + 8))
    file.writeUInt32LE(at, pos);
  return file;
}
function fixture() {
  write("policy.json", JSON.stringify(policy));
  for (const [prefix, at, delay] of [
    ["before", 100, 601],
    ["after", 120, 300],
  ] as const) {
    for (const side of ["ingress", "egress"]) write(`${prefix}.${side}.pcap`, capture(side, at));
    write(`${prefix}.events.csv`, `timestamp_ms,event\n${at * 1000 + 3},DETECT`);
    write(`${prefix}.service.csv`, `timestamp_ms,ok,latency_ms\n${at * 1000},1,${delay}`);
    write(`${prefix}.resources.csv`, `timestamp_ms,cpu_pct,memory_pct\n${at * 1000},1,2`);
  }
}
beforeAll(() => {
  execFileSync(process.execPath, ["build-diagnosis.mjs", cli], { timeout: 20000 });
}, 25000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
it("replays separate inputs and binds the report to the measured policy and files", () => {
  fixture();
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const doc = JSON.parse(result.stdout);
  expect(doc).toMatchObject({
    kind: "offline_diagnosis_v1",
    basis: "RAW_PAIR",
    defense_verdict: null,
    trials: [
      { status: "BASELINE", findings: [{ metric: "latency", value: 601 }] },
      { status: "RETURNED_TO_RANGE", restored: ["latency"] },
    ],
  });
  const fileHash = (leaf: string) =>
    createHash("sha256")
      .update(readFileSync(join(dir, leaf)))
      .digest("hex");
  expect(doc.policy_sha256).toBe(fileHash("policy.json"));
  expect(doc.trials[1].evidence.service.sha256).toBe(fileHash("after.service.csv"));
  expect(doc.trials[1].evidence.ingress.sha256).toBe(fileHash("after.ingress.pcap"));
  expect(doc.pair_checks).toEqual({
    ingress_profile: true,
    egress_windows: true,
    sample_times: true,
  });
  expect(doc.trials[1].observed.changes.latency).toBe("IMPROVED");
  expect(doc.trials[1].observed.values.latency).toBe(300);
  expect(result.stdout).not.toContain("SYNTHETIC-P2");
  expect(result.stdout).not.toContain(dir);
  expect(run().stdout).toBe(result.stdout);
  expect(readFileSync(join(dir, "policy.json"), "utf8")).toBe(JSON.stringify(policy));
});
it("rejects a different workload, clock or sample schedule even for identical counts", () => {
  fixture();
  const changed = capture("ingress", 120);
  changed[110] ^= 1;
  write("after.ingress.pcap", changed);
  expect(run().status).toBe(3);
  expect(JSON.parse(run().stdout).trials[1]).toMatchObject({
    status: "INCONCLUSIVE",
    blockers: ["INGRESS_PROFILE"],
  });
  fixture();
  const timing = capture("ingress", 120);
  timing.writeUInt32LE(900, 24 + 104 + 4);
  write("after.ingress.pcap", timing);
  expect(JSON.parse(run().stdout).trials[1].blockers).toContain("INGRESS_PROFILE");
  fixture();
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120001,1,300");
  expect(JSON.parse(run().stdout).trials[1].blockers).toContain("SAMPLE_TIMES");
  fixture();
  write("after.egress.pcap", capture("egress", 130));
  expect(JSON.parse(run().stdout).trials[1].blockers).toContain("EGRESS_WINDOW");
});
it("distinguishes open issues, missing evidence, and invalid inputs without leaking them", () => {
  fixture();
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120000,1,550");
  expect(run().status).toBe(1);
  rmSync(join(dir, "after.resources.csv"));
  expect(run().status).toBe(3);
  fixture();
  write("policy.json", JSON.stringify(policy).replace("{", '{"version":1,'));
  expect(run().status).toBe(2);
  fixture();
  rmSync(join(dir, "before.events.csv"));
  symlinkSync("after.events.csv", join(dir, "before.events.csv"));
  const r = run();
  rmSync(join(dir, "before.events.csv"));
  expect(r.status).toBe(2);
  expect(r.stdout).toBe("");
  expect(r.stderr).not.toContain(dir);
});

it("distinguishes a missing ingress window from a valid empty egress capture", () => {
  fixture();
  write("after.ingress.pcap", capture("ingress", 120).subarray(0, 24));
  const invalid = run();
  expect(invalid.status).toBe(2);
  expect(invalid.stdout).toBe("");
  fixture();
  write("after.egress.pcap", capture("egress", 120).subarray(0, 24));
  const empty = run();
  expect(empty.status).toBe(3);
  const last = JSON.parse(empty.stdout).trials[1];
  expect(last.status).toBe("INCONCLUSIVE");
  expect(last.blockers).toContain("CAPTURE_BASIS");
  expect(last.restored).toEqual([]);
});

it("reports a closed output pipe as an execution error rather than a finding", async () => {
  const input = await encodeProject(createProject("Output"));
  const child = spawn(process.execPath, [cli, "--project"], { cwd: dir, timeout: 5000 });
  const closed = once(child, "close");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk;
  });
  // Withhold input until the reader has closed; the report cannot race this close.
  const disconnected = once(child.stdout, "close");
  child.stdout.destroy();
  await disconnected;
  child.stdin.end(input);
  expect(await closed, errors).toEqual([2, null]);
  expect(errors).toContain("Cannot write diagnostic report");
  expect(errors).not.toContain(dir);
});

// An extra observation is opt-in, never inferred from leftover files in a pair directory.
function confirmFixture(latency = 290, cpu = 1) {
  fixture();
  for (const side of ["ingress", "egress"]) write(`followup.${side}.pcap`, capture(side, 140));
  write("followup.events.csv", "timestamp_ms,event\n140003,DETECT");
  write("followup.service.csv", `timestamp_ms,ok,latency_ms\n140000,1,${latency}`);
  write("followup.resources.csv", `timestamp_ms,cpu_pct,memory_pct\n140000,${cpu},2`);
}
const verify = (code: number) => {
  const p = spawnSync(process.execPath, [cli, "--confirm"], { cwd: dir, encoding: "utf8" });
  expect(p.status, p.stderr).toBe(code);
  if (code === 2) {
    expect(p.stdout).toBe("");
    expect(p.stderr).not.toContain(dir);
    return;
  }
  expect(p.stderr).toBe("");
  const doc = JSON.parse(p.stdout);
  expect(doc).toMatchObject({ basis: "RAW_SERIES", defense_verdict: null });
  expect(doc.trials).toHaveLength(3);
  expect(doc.status).toBe(doc.trials[2].followUp.status);
  return doc;
};
it("confirms two returns, catches recurrence and does not hide a transient side effect", () => {
  confirmFixture();
  const doc = verify(0);
  expect(doc.status).toBe("REPEATED_RETURN");
  expect(doc.trials[2].followUp.next_action).toBe("MONITOR");
  expect(doc.trials[2].followUp.issues[0].values).toEqual([601, 300, 290]);
  expect(doc.trials[2].evidence.service.sha256).toBe(
    createHash("sha256")
      .update(readFileSync(join(dir, "followup.service.csv")))
      .digest("hex"),
  );
  expect(verify(0)).toEqual(doc);
  confirmFixture(510);
  expect(verify(1).trials[2].followUp).toMatchObject({
    status: "RECURRENCE",
    next_action: "REVIEW_RECURRENCE",
  });
  expect(run().status).toBe(0);
  confirmFixture();
  write("after.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n120000,92,2");
  const transient = verify(1);
  expect(transient.status).toBe("REVIEW");
  expect(transient.trials[2].followUp.issues[1].result).toBe("TEMPORARY_BREACH");
  confirmFixture();
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120000,1,530");
  expect(verify(1).trials[2].followUp.issues[0].result).toBe("LATE_RETURN");
  write("before.service.csv", "timestamp_ms,ok,latency_ms\n100000,1,400");
  write("after.service.csv", "timestamp_ms,ok,latency_ms\n120000,1,350");
  expect(verify(0).status).toBe("STABLE");
});

it("withholds cross-trial claims for any broken link while retaining the measured values", () => {
  function held(reason: string) {
    const doc = verify(3);
    expect(doc.status).toBe("INCONCLUSIVE");
    expect(doc.trials[2].followUp).toMatchObject({ issues: [], worsened: [] });
    expect(doc.trials[2].followUp.blockers).toContain(reason);
    return doc;
  }
  confirmFixture();
  write("followup.events.csv", readFileSync(join(dir, "before.events.csv")));
  held("REUSED_INPUT");
  confirmFixture();
  write("before.service.csv", "timestamp_ms,ok,latency_ms\n100001,1,601");
  const doc = held("SAMPLE_TIMES");
  expect(doc.trials[1].status).toBe("INCONCLUSIVE");
  expect(doc.trials[2].blockers).toEqual([]);
  expect(doc.trials[2].observed.values.latency).toBe(290);
  confirmFixture();
  const changed = capture("ingress", 140);
  changed[110] ^= 1;
  write("followup.ingress.pcap", changed);
  const mismatch = held("INGRESS_PROFILE");
  expect(mismatch.trials[1].status).toBe("RETURNED_TO_RANGE");
  expect(mismatch.trials[2].observed.changes).toBeNull();
  expect(mismatch.followup_checks.ingress_profile).toBe(false);
  confirmFixture();
  write("followup.egress.pcap", capture("egress", 150));
  held("EGRESS_WINDOW");
  confirmFixture();
  rmSync(join(dir, "followup.resources.csv"));
  held("MISSING_METRIC");
  rmSync(join(dir, "followup.ingress.pcap"));
  verify(2);
});

// Change files are offline operator statements; only raw observations determine the outcome.
const invokeChange = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
function recordChange() {
  const result = invokeChange("--record-change", "CHG-72", "110000", "latency");
  expect(result.status, result.stderr).toBe(0);
  write("change.json", result.stdout);
  return result.stdout;
}

it("links an existing breach to a change before any retest and distinguishes relapse from a side effect", () => {
  fixture();
  rmSync(join(dir, "after.ingress.pcap"));
  const raw = recordChange();
  const record = JSON.parse(raw);
  expect(record).toMatchObject({
    kind: "offline_change_v1",
    reference: "CHG-72",
    applied_at_ms: 110000,
    metric: "latency",
    policy,
    baseline: { value: 601, window: [100000, 100009] },
  });
  expect(record.baseline.evidence.service.sha256).toBe(
    createHash("sha256")
      .update(readFileSync(join(dir, "before.service.csv")))
      .digest("hex"),
  );
  expect(record).not.toHaveProperty("status");
  expect(raw).not.toContain(dir);
  for (const [ms, cpu, code, overall, targeted] of [
    [290, 1, 0, "REPEATED_RETURN", "REPEATED_RETURN"],
    [525, 1, 1, "RECURRENCE", "RECURRENCE"],
    [290, 91, 1, "REVIEW", "REPEATED_RETURN"],
  ] as const) {
    confirmFixture(ms, cpu);
    const r = invokeChange("--verify-change");
    expect(r.status, r.stderr).toBe(code);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({
      status: overall,
      defense_verdict: null,
      basis: "RAW_SERIES",
      change: {
        reference: "CHG-72",
        applied_at_ms: 110000,
        metric: "latency",
        result: targeted,
        values: [601, 300, ms],
        unit: "ms",
        causal_effect: null,
        record_sha256: createHash("sha256").update(raw).digest("hex"),
      },
    });
    expect(doc.change.result).toBe(doc.trials[2].followUp.issues[0].result);
    expect(doc.change.next_action).toBe(doc.trials[2].followUp.next_action);
    expect(verify(code)).not.toHaveProperty("change");
    expect(readFileSync(join(dir, "change.json"), "utf8")).toBe(raw);
  }
});

it("rejects a different baseline, policy, invalid timing or non-breach, without leaking input", () => {
  confirmFixture();
  const raw = recordChange();
  const reject = (...args: string[]) => {
    const p = invokeChange(...args);
    expect(p.status).toBe(2);
    expect(p.stdout).toBe("");
    expect(p.stderr).not.toContain(dir);
    expect(p.stderr).not.toContain("PRIVATE");
  };
  for (const at of ["100009", "100000", " 110000", "110000.0", "1e5", "0110000"])
    reject("--record-change", "CHG-72", at, "latency");
  reject("--record-change", "PRIVATE PATH", "110000", "latency");
  reject("--record-change", "CHG-72", "110000", "cpu");
  reject("--record-change", "CHG-72", "110000", "__proto__");
  write("before.events.csv", "timestamp_ms,event\n100004,DETECT");
  reject("--verify-change");
  confirmFixture();
  write("policy.json", JSON.stringify({ ...policy, limits: { ...defaults, cpu_pct: 84 } }));
  reject("--verify-change");
  confirmFixture();
  for (const v of [
    raw.replace("110000", "120000"),
    raw.replace("110000", "130000"),
    raw.replace("{", '{"metric":"latency",'),
    raw.replace("{", '{"status":"PRIVATE",'),
    raw.replace('"value":601', '"value":600'),
    raw.replace('"applied_at_ms":110000', '"applied_at_ms":"110000"'),
    raw.trimEnd(),
    "\uFEFF" + raw,
    " ".repeat(8193),
  ]) {
    write("change.json", v);
    reject("--verify-change");
  }
  expect(verify(0).status).toBe("REPEATED_RETURN");
  rmSync(join(dir, "change.json"));
  reject("--verify-change");
  write("copy.json", raw);
  symlinkSync("copy.json", join(dir, "change.json"));
  try {
    reject("--verify-change");
  } finally {
    rmSync(join(dir, "change.json"));
  }
});

it("rejects invalid UTF-8 in an otherwise valid change record without a partial report", () => {
  confirmFixture();
  const raw = recordChange();
  const split = raw.indexOf("CHG-72");
  expect(split).toBeGreaterThan(0);
  const bytes = Buffer.concat([
    Buffer.from(raw.slice(0, split)),
    Buffer.from([0xff]),
    Buffer.from(raw.slice(split)),
  ]);
  write("change.json", bytes);
  const rejected = invokeChange("--verify-change");
  expect(rejected.status).toBe(2);
  expect(rejected.stdout).toBe("");
  expect(readFileSync(join(dir, "change.json"))).toEqual(bytes);
});

it("rejects a change at the follow-up start even when the first retest starts later", () => {
  confirmFixture();
  recordChange();
  // Keep the whole follow-up aligned. Order alone would withhold rather than reject.
  for (const side of ["ingress", "egress"]) write(`followup.${side}.pcap`, capture(side, 110));
  write("followup.events.csv", "timestamp_ms,event\n110003,DETECT");
  write("followup.service.csv", "timestamp_ms,ok,latency_ms\n110000,1,290");
  write("followup.resources.csv", "timestamp_ms,cpu_pct,memory_pct\n110000,1,2");
  const unbound = verify(3);
  expect(unbound.trials[1].window[0]).toBe(120000);
  expect(unbound.trials[2].window[0]).toBe(110000);
  expect(unbound.trials[2].followUp.blockers).toContain("WINDOW_ORDER");
  const rejected = invokeChange("--verify-change");
  expect(rejected.status).toBe(2);
  expect(rejected.stdout).toBe("");
});

it("binds an exact probe fraction and keeps a missing latency out of the selectable findings", () => {
  confirmFixture();
  write("before.service.csv", "timestamp_ms,ok,latency_ms\n100000,0,");
  expect(invokeChange("--record-change", "CHG-72", "110000", "latency").status).toBe(2);
  const record = invokeChange("--record-change", "CHG-72", "110000", "availability");
  expect(record.status).toBe(0);
  expect(JSON.parse(record.stdout).baseline).toMatchObject({
    fraction: { numerator: 0, denominator: 1 },
    value: 0,
    target: { min: 9900, unit: "bp" },
  });
  write("change.json", record.stdout);
  const held = invokeChange("--verify-change");
  expect(held.status).toBe(3);
  expect(JSON.parse(held.stdout).change).toMatchObject({
    result: null,
    values: [0, 10000, 10000],
    unit: "bp",
  });
});

it("keeps a valid record but withholds effect when the independent measurements are incomplete", () => {
  confirmFixture();
  recordChange();
  rmSync(join(dir, "followup.resources.csv"));
  const held = invokeChange("--verify-change");
  expect(held.status).toBe(3);
  expect(JSON.parse(held.stdout)).toMatchObject({
    status: "INCONCLUSIVE",
    change: { result: null, next_action: "COLLECT_EVIDENCE", causal_effect: null },
  });
});

it("replays a checked backup without treating the imported history as verified", async () => {
  const pair = await compareCaptures(
    new Uint8Array(capture("ingress", 100)),
    new Uint8Array(capture("egress", 100)),
    policy.range,
  );
  const entry = {
    ...pair,
    observations: await collect(pair, defaults, {
      service: new TextEncoder().encode("timestamp_ms,ok,latency_ms\n100001,0,"),
    }),
    compared_at: "2026-01-01T00:00:00.000Z",
  };
  const raw = await encodeProject(
    append({ ...createProject("Probe"), scenarios: [policy] }, 0, entry),
  );
  const invoke = (input: string) =>
    spawnSync(process.execPath, [cli, "--project"], { input, encoding: "utf8", cwd: dir });
  const r = invoke(raw);
  expect(r.status, r.stderr).toBe(3);
  expect(JSON.parse(r.stdout)).toMatchObject({
    basis: "SUMMARY_ONLY",
    trials: [{ status: "BASELINE" }],
  });
  expect(invoke(raw.replace("Probe", "Other")).status).toBe(2);
  expect(invoke(" ".repeat(524289)).status).toBe(2);
});
