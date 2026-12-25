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
