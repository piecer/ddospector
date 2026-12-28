import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  createProject,
  encodeProject,
  decodeProject,
  append,
  version,
  maxRecords,
} from "./project";
import { summary } from "./projectSummary";
import { diagnose } from "./diagnosis";
import { digest } from "../scenarios/json";
import { compareCaptures } from "./capture";
import { defaults, collect } from "./telemetry";

const range = { minimum: 95, maximum: 100 };
const scenario = { name: "서비스", version: 1, range, limits: defaults };
const pair = async (id: string) => {
  const file = (s: string) =>
    new Uint8Array(readFileSync(`public/evidence-samples-v1/${id}-${s}.pcap`));
  const report = await compareCaptures(file("ingress"), file("egress"), range);
  return {
    ...report,
    observations: await collect(report, defaults, "example"),
    compared_at: "2026-01-01T00:00:00.000Z",
  };
};

it("keeps an exact server reference, never a definition, in a portable project", async () => {
  const server = {id:"40574ede-5890-4c76-8a78-2dcec6429b85",version:2,digest:"a".repeat(64)};
  const linked = (ref: typeof server) => ({...createProject("회귀"), scenarios: [{...scenario,server:ref}]});
  expect(await decodeProject(await encodeProject(linked(server)))).toEqual(linked(server));
  for(const bad of [{...server,id:"bad"},{...server,version:0},{...server,digest:"abc"},{...server,raw:"no"}]) {
    await expect(encodeProject(linked(bad))).rejects.toThrow();
  }
});

it("retains a named scenario's thresholds through an offline backup", async () => {
  const p = { ...createProject("랩 1"), scenarios: [scenario] };
  expect(await decodeProject(await encodeProject(p))).toEqual(p);
});

it("restores the saved scenario index, rejects impossible selections and keeps legacy backups", async () => {
  const legacy = { ...createProject("점검"), scenarios: [scenario] };
  const raw = async (project: unknown) => JSON.stringify({
    kind: "offline_trial_project_v1", project, sha256: await digest(project),
  });
  expect(await decodeProject(await raw(legacy))).toEqual(legacy);
  const current = { ...legacy, selected: 0 };
  expect(await decodeProject(await encodeProject(current))).toEqual(current);
  for (const selected of [1, -1, null, false, "0"]) {
    await expect(decodeProject(await raw({ ...legacy, selected }))).rejects.toThrow();
  }
});

it("rejects an unrelated field even if a checksum was recomputed", async () => {
  const project = { ...createProject("Test"), extra: "not retained" };
  const raw = JSON.stringify({
    kind: "offline_trial_project_v1",
    project,
    sha256: await digest(project),
  });
  await expect(decodeProject(raw)).rejects.toThrow();
});

it("derives metrics from actual local files", async () => {
  expect((await pair("violation")).observations.service.success_bp).toBe(7500);
});

const project = () => ({ ...createProject("Test"), scenarios: [scenario] });
it("binds old results to immutable versions and excludes a new policy from the baseline", async () => {
  const first = append(project(), 0, await pair("violation"));
  const change = { range: { minimum: 80, maximum: 100 }, limits: defaults };
  const second = version(first, scenario.name, change);
  const revisions = { ...first, scenarios: [...first.scenarios, second] };
  const latest = await pair("complete");
  expect(() => append(revisions, 1, latest)).toThrow("INVALID");
  const next = append(revisions, 1, { ...latest, range: change.range });
  const restored = await decodeProject(await encodeProject(next));
  expect(restored).toEqual(next);
  const result = summary(restored);
  expect(result.results[0].criteria).toMatchObject({ match: "OUTSIDE", cpu: "OUTSIDE" });
  expect(result.results[1].previous).toBeNull();
  expect(result.scenarios.map((s) => s.version)).toEqual([1, 2]);
});
it("compares distance from the expected band, not a blanket preference for higher delivery", async () => {
  const bounds = { minimum: 0, maximum: 0 };
  const a = await pair("complete"),
    b = await pair("violation");
  const first = append({ ...project(), scenarios: [{ ...scenario, range: bounds }] }, 0, {
    ...a,
    range: bounds,
  });
  const next = append(first, 0, { ...b, range: bounds });
  const result = summary(next);
  expect(result.results[1].changes).toMatchObject({
    match: "IMPROVED",
    cpu: "WORSENED",
    memory: "WORSENED",
    availability: "WORSENED",
    latency: "WORSENED",
  });
  expect(result.results[1].previous).toBe(1);
  expect(result.defense_verdict).toBeNull();
});
it("does not fill in missing values or mix observation provenance", async () => {
  const one = append(project(), 0, await pair("unknown"));
  const a = await pair("complete");
  const two = append(one, 0, a);
  const mixed = append(two, 0, {
    ...a,
    observations: { ...a.observations, provenance: "UNVERIFIED" },
  });
  const rows = summary(mixed).results;
  expect(rows[1].changes.cpu).toBe("UNKNOWN");
  expect(rows[1].changes.availability).toBe("IMPROVED");
  expect(rows[2].previous).toBeNull();
});
it("refuses oversized history instead of evicting prior records", async () => {
  const entry = await pair("complete");
  const first = append(project(), 0, entry);
  const full = { ...first, records: Array.from({ length: maxRecords }, () => first.records[0]) };
  expect(await decodeProject(await encodeProject(full))).toEqual(full);
  expect(() => append(full, 0, entry)).toThrow();
  expect(full.records).toHaveLength(maxRecords);
});

it("rejects malformed or inconsistent records even after a matching digest", async () => {
  const p = append(project(), 0, await pair("violation"));
  const row = p.records[0],
    o = row.observations!;
  for (const patch of [
    { scenario: 2 },
    { matched: 12 },
    { compared_at: "invalid" },
    { observations: null },
    { observations: { ...o, successes: 20 } },
    { observations: { ...o, p95_ms: null } },
    { observations: { ...o, events: { ...o.events, sha256: null } } },
    { observations: { ...o, resources: { ...o.resources, file: "name" } } },
    { observations: { ...o, peak_cpu_bp: 10001 } },
    { observations: { ...o, end_ms: o.start_ms - 1 } },
  ]) {
    const project = { ...p, records: [{ ...row, ...patch }] };
    const raw = JSON.stringify({
      kind: "offline_trial_project_v1",
      project,
      sha256: await digest(project),
    });
    await expect(decodeProject(raw)).rejects.toThrow();
  }
  const original = await encodeProject(p);
  for (const input of [
    original.replace('"matched":9', '"matched":7'),
    original.replace('"name":', '"name":"test","name":'),
    original.replace('"matched":9', '"matched":9.0'),
    original.replace('"matched":9', '"matched":9e0'),
    original.replace('"kind":', '"__proto__":{},"kind":'),
    " ".repeat(524289),
  ]) {
    expect(input).not.toBe(original);
    await expect(decodeProject(input)).rejects.toThrow();
  }
});

it("does not infer that unseen inputs matched, or apply a service threshold to capture-only trials", async () => {
  const a = await pair("complete");
  const files = (s: string) =>
    new Uint8Array(readFileSync(`public/evidence-samples-v1/complete-${s}.pcap`));
  const record = await compareCaptures(files("ingress").slice(0, 24), files("egress"), range);
  const p = append({ ...project(), scenarios: [{ ...scenario, limits: null }] }, 0, {
    ...record,
    compared_at: a.compared_at,
  });
  expect(summary(p).criterion_counts).toEqual({ WITHIN: 0, OUTSIDE: 0, UNKNOWN: 1, NA: 5 });
  expect(summary(p).results[0].values.match).toBeNull();
});

it("does not accept a recomputed backup with altered bundled observations", async () => {
  const p = append(project(), 0, await pair("complete"));
  const observed = p.records[0].observations!;
  const changed = {
    ...p,
    records: [{ ...p.records[0], observations: { ...observed, p95_ms: 4567 } }],
  };
  const raw = JSON.stringify({
    kind: "offline_trial_project_v1",
    project: changed,
    sha256: await digest(changed),
  });
  await expect(decodeProject(raw)).rejects.toThrow();
});

it("prioritizes service risk, relates evidence and supplies a measurable recheck", async () => {
  const p = append(project(), 0, await pair("violation"));
  const d = diagnose(p);
  expect(d.defense_verdict).toBeNull();
  const row = d.trials[0];
  expect(row.status).toBe("BASELINE");
  expect(row.findings.map((f) => f.metric)).toEqual(["availability", "latency", "match", "cpu"]);
  expect(row.findings[0]).toMatchObject({
    state: "OUTSIDE",
    value: 7500,
    target: { min: 9900, max: 10000, unit: "bp" },
    evidence: ["service"],
    reason: "BELOW_MINIMUM",
    priority: "HIGH",
    action: "CHECK_SERVICE",
    fraction: { numerator: 3, denominator: 4 },
  });
  expect(row.context).toEqual(["SERVICE_AND_RESOURCE", "SERVICE_AND_BLOCK"]);
  expect(row.evidence.service).toEqual(p.records[0].observations!.service);
  expect(row.evidence.resources?.excluded).toBe(1);
  expect(row.source).toBe("SYNTHETIC/SYNTHETIC");
  expect(row.window).toEqual([1700000000000, 1700000000009]);
  expect(row.findings.find((f) => f.metric === "match")?.evidence).toEqual(["ingress", "egress"]);
  expect(row.findings.find((f) => f.metric === "cpu")?.value).toBe(9250);
});

it("separates collection gaps from violations and never treats a block as detection", async () => {
  const input = await pair("complete");
  const observations = await collect(input, defaults, {
    events: new TextEncoder().encode("timestamp_ms,event\n1700000000002,BLOCK"),
    service: new TextEncoder().encode("timestamp_ms,ok,latency_ms\n1700000000005,0,"),
  });
  const review = diagnose(append(project(), 0, { ...input, observations })).trials[0];
  const gaps = review.findings.filter((f) => f.state === "UNKNOWN");
  expect(gaps.map((f) => [f.metric, f.reason, f.action])).toEqual([
    ["latency", "NO_SUCCESSFUL_PROBE", "COLLECT_EVIDENCE"],
    ["detection", "NO_DETECT_EVENT", "COLLECT_EVIDENCE"],
    ["cpu", "MISSING_SOURCE", "COLLECT_EVIDENCE"],
    ["memory", "MISSING_SOURCE", "COLLECT_EVIDENCE"],
  ]);
  expect(review.findings[0]).toMatchObject({ metric: "availability", value: 0, state: "OUTSIDE" });
  expect(review.evidence.service?.sha256).toBe(observations.service.sha256);
  expect(review.observed.blocks).toBe(1);
  const empty = await collect(input, defaults, {
    service: new TextEncoder().encode("timestamp_ms,ok,latency_ms"),
    events: new TextEncoder().encode("timestamp_ms,event\n1700000000010,DETECT"),
  });
  const reasons = diagnose(
    append(project(), 0, { ...input, observations: empty }),
  ).trials[0].findings.map((f) => f.reason);
  expect(reasons).toEqual([
    "EMPTY_SOURCE",
    "EMPTY_SOURCE",
    "OUT_OF_WINDOW",
    "MISSING_SOURCE",
    "MISSING_SOURCE",
  ]);
});

// Shift the capture clock without changing observed transport bytes. The resulting
// files are NOT registered samples; they still cannot certify an actual device.
async function measured(at: number, cpu: number, p95: number, memory = 60) {
  const file = (side: string) => {
    const bytes = new Uint8Array(readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`));
    const view = new DataView(bytes.buffer);
    for (let offset = 24; offset < bytes.length; offset += 16 + view.getUint32(offset + 8, true)) {
      view.setUint32(offset, at, true);
    }
    return bytes;
  };
  const capture = await compareCaptures(file("ingress"), file("egress"), range);
  const encode = (s: string) => new TextEncoder().encode(s);
  const observations = await collect(capture, defaults, {
    events: encode(`timestamp_ms,event\n${at * 1000 + 1},DETECT`),
    service: encode(`timestamp_ms,ok,latency_ms\n${at * 1000},1,${p95}`),
    resources: encode(`timestamp_ms,cpu_pct,memory_pct\n${at * 1000},${cpu},${memory}`),
  });
  return { ...capture, observations, compared_at: new Date(at * 1000).toISOString() };
}
it("separates return to target, partial progress and a new side effect", async () => {
  const one = append(project(), 0, await measured(100, 95, 650));
  const follow = async (cpu: number, latency: number, mem = 60) =>
    diagnose(append(one, 0, await measured(101, cpu, latency, mem))).trials[1];
  expect(await follow(85, 500)).toMatchObject({
    status: "RETURNED_TO_RANGE",
    previous: 1,
    restored: ["latency", "cpu"],
    worsened: [],
    blockers: [],
    findings: [],
  });
  expect(await follow(90, 510)).toMatchObject({ status: "PARTIAL", restored: [] });
  expect(await follow(85, 500, 92)).toMatchObject({
    status: "TRADE_OFF",
    worsened: ["memory"],
    newBreaches: ["memory"],
  });
  expect(await follow(85, 500, 61)).toMatchObject({
    status: "TRADE_OFF",
    worsened: ["memory"],
    newBreaches: [],
  });
  expect(await follow(96, 650)).toMatchObject({ status: "REGRESSION", worsened: ["cpu"] });
  expect(await follow(95, 650)).toMatchObject({ status: "OPEN" });
});

it("recognizes improvements and deterioration inside the target band symmetrically", async () => {
  const before = append(project(), 0, await measured(100, 50, 400));
  const result = diagnose(append(before, 0, await measured(101, 60, 300))).trials[1];
  expect(result).toMatchObject({
    status: "TRADE_OFF",
    progress: ["latency"],
    worsened: ["cpu"],
    restored: [],
    newBreaches: [],
    findings: [],
  });
  const open = append(project(), 0, await measured(100, 95, 400));
  expect(diagnose(append(open, 0, await measured(101, 95, 300))).trials[1]).toMatchObject({
    status: "OPEN",
    progress: ["latency"],
  });
});

it("omits server references and unused names without changing scenario indices or backups", async () => {
  const server = { id: "40574ede-5890-4c76-8a78-2dcec6429b85", version: 2, digest: "a".repeat(64) };
  const p = append(
    { ...project(), scenarios: [{ ...scenario, name: "Not shared" }, { ...scenario, server }] },
    1,
    await pair("complete"),
  );
  const review = diagnose(p);
  expect(review.trials[0].scenario).toBe(1);
  expect(review.scenarios).toEqual([null, scenario]);
  expect(JSON.stringify(review)).not.toContain(server.id);
  expect(JSON.stringify(review)).not.toContain("Not shared");
  expect((await decodeProject(await encodeProject(p))).scenarios[1].server).toEqual(server);
});

it("tracks the same breach across two rechecks and flags a recurrence or side effect", async () => {
  const first = append(project(), 0, await measured(100, 40, 650));
  const second = append(first, 0, await measured(120, 40, 300));
  const third = async (cpu: number, ms: number) =>
    diagnose(append(second, 0, await measured(140, cpu, ms))).trials[2].followUp;
  expect(diagnose(second).trials[1].followUp).toBeNull();
  expect(await third(40, 290)).toMatchObject({
    sequences: [1, 2, 3],
    status: "REPEATED_RETURN",
    blockers: [],
    issues: [
      {
        metric: "latency",
        values: [650, 300, 290],
        result: "REPEATED_RETURN",
        target: { max: 500, unit: "ms" },
        evidence: ["service"],
      },
    ],
  });
  expect(await third(40, 510)).toMatchObject({
    status: "RECURRENCE",
    issues: [{ metric: "latency", result: "RECURRENCE" }],
  });
  expect(await third(91, 290)).toMatchObject({
    status: "REVIEW",
    worsened: ["cpu"],
    issues: [
      { metric: "latency", result: "REPEATED_RETURN" },
      { metric: "cpu", result: "NEW_BREACH" },
    ],
  });
  expect(await third(45, 290)).toMatchObject({ status: "REVIEW", worsened: ["cpu"] });
});

it("keeps the follow-up tied to one version and rejects non-adjacent reuse even if the latest pair looks good", async () => {
  const a = append(project(), 0, await measured(100, 40, 650));
  const split = { ...a, scenarios: [scenario, { ...scenario, version: 2 }] };
  const other = append(split, 1, await measured(110, 99, 900));
  const b = append(other, 0, await measured(120, 40, 300));
  const p = append(b, 0, await measured(140, 40, 290));
  const { trials } = diagnose(p);
  expect(trials[2].followUp).toBeNull();
  expect(trials[3].followUp).toMatchObject({
    sequences: [1, 3, 4],
    status: "REPEATED_RETURN",
    next_action: "CHECK_ORIGINALS",
  });
  const replay = { ...p.records[3], egress: p.records[0].egress };
  const row = diagnose({ ...p, records: [...b.records, replay] }).trials[3];
  expect(row.status).toBe("NO_BREACH");
  expect(row.followUp).toMatchObject({
    status: "INCONCLUSIVE",
    blockers: ["REUSED_INPUT"],
    issues: [],
    next_action: "COLLECT_EVIDENCE",
  });
});

it("does not skip a different source in the middle of an explicitly ordered raw series", async () => {
  const first = append(project(), 0, await measured(100, 40, 650));
  const middle = append(first, 0, await pair("complete"));
  const history = append(middle, 0, await measured(140, 40, 290));
  expect(diagnose(history).trials[2].followUp).toBeNull();
  const raw = diagnose(history, [[], []]).trials[2];
  expect(raw.previous).toBe(2);
  expect(raw.observed.changes).toBeNull();
  expect(raw.followUp?.status).toBe("INCONCLUSIVE");
  expect(raw.followUp?.blockers).toContain("SOURCE_MISMATCH");
  expect(raw.followUp?.blockers).toContain("SYNTHETIC");
  expect(() => diagnose(history, [[]])).toThrow("Invalid retest chain");
});

it("declines apparent improvements when evidence or collection conditions are not comparable", async () => {
  const p = append(
    append(project(), 0, await measured(100, 95, 650)),
    0,
    await measured(101, 75, 100),
  );
  const [a, b] = p.records,
    o = b.observations!;
  const review = (r: typeof b) => diagnose({ ...p, records: [a, r] }).trials[1];
  const blocked = (r: typeof b, code: string) => {
    const x = review(r);
    expect(x.status).toBe("INCONCLUSIVE");
    expect(x.blockers).toContain(code);
    expect(x.restored).toEqual([]);
    expect(x.progress).toEqual([]);
  };
  blocked(a, "REUSED_INPUT");
  blocked({ ...b, ingress: a.ingress }, "REUSED_INPUT");
  blocked({ ...b, egress: b.ingress }, "CAPTURE_BASIS");
  blocked(
    { ...b, egress: { ...b.egress, records: 0, comparable: 0 }, matched: 0 },
    "CAPTURE_BASIS",
  );
  blocked({ ...b, ingress: { ...b.ingress, records: 11, comparable: 11 } }, "INGRESS_COUNT");
  blocked({ ...b, observations: { ...o, service: { ...o.service, included: 2 } } }, "SAMPLE_COUNT");
  blocked(
    {
      ...b,
      observations: { ...o, service: { ...o.service, sha256: a.observations!.service.sha256 } },
    },
    "REUSED_INPUT",
  );
  blocked({ ...b, observations: { ...o, end_ms: o.end_ms + 1 } }, "WINDOW_DURATION");
  blocked({ ...b, observations: { ...o, start_ms: 100000, end_ms: 100009 } }, "WINDOW_ORDER");
  blocked(
    { ...b, observations: { ...o, first_detection_ms: null, detections: 0 } },
    "MISSING_METRIC",
  );
  const standalone = append(
    append(project(), 0, await pair("violation")),
    0,
    await pair("complete"),
  );
  expect(diagnose(standalone).trials[1].blockers).toContain("SYNTHETIC");
  expect(
    diagnose(append(standalone, 0, await measured(101, 75, 100))).trials[2].previous,
  ).toBeNull();
  const pcOnly = {
    ...p,
    scenarios: [{ ...scenario, limits: null }],
    records: p.records.map((r) => ({ ...r, observations: null })),
  };
  expect(diagnose(pcOnly).trials[1].blockers).toContain("NO_WINDOW");
});
