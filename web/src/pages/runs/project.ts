import { canonical, digest, parseJSON, utf8Length } from "../scenarios/json";
import { recordLimit, validRange, type Comparison, type MatchRange } from "./capture";
import { collect, limitKeys, validLimits, type Limits, type Observations } from "./telemetry";
import { sampleCatalog } from "../evidence/catalog";
import { uuid } from "./wire";

export const projectBytes = 512 * 1024;
export function validName(value: string) {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]{0,47}$/u.test(value)
  );
}
export const maxScenarios = 32,
  maxRecords = 100;
export type Settings = { range: MatchRange; limits: Limits | null };
export type ServerLink = { id: string; version: number; digest: string };
export type Scenario = Settings & { name: string; version: number; server?: ServerLink };
export type TrialEntry = Comparison & { compared_at: string; observations?: Observations };
export type Project = { name: string; scenarios: Scenario[]; records: Reading[]; selected?: number };

// Old backups did not store the operator's selection. Prefer the newest criteria
// in that case rather than inferring intent from an older trial.
export function selection(project?: Project) {
  return project?.selected ?? (project?.scenarios.length ?? 0) - 1;
}
export type Reading = ReturnType<typeof reading>;
export function sameSettings(a: Settings, b: Settings) {
  return canonical(a.range) === canonical(b.range) && canonical(a.limits) === canonical(b.limits);
}
export function version(project: Project, name: string, settings: Settings): Scenario {
  const versions = project.scenarios.filter((s) => s.name === name);
  return {
    name,
    version: versions.length + 1,
    range: { ...settings.range },
    limits: settings.limits ? { ...settings.limits } : null,
  };
}
function observations(o: Observations) {
  const channel = (
    s: Observations["service"] | Observations["events"] | Observations["resources"],
  ) => ({ sha256: s.sha256, included: s.included, excluded: s.excluded });
  // Keep facts, not UI state, arbitrary imported verdicts, or packet and event contents.
  return {
    provenance: o.provenance,
    start_ms: o.start_ms,
    end_ms: o.end_ms,
    events: channel(o.events),
    service: channel(o.service),
    resources: channel(o.resources),
    detections: o.events.detections,
    first_detection_ms: o.events.first_detection_ms,
    successes: o.service.successes,
    p95_ms: o.service.p95_ms,
    peak_cpu_bp: o.resources.peak_cpu_bp,
    mean_cpu_bp: o.resources.mean_cpu_bp,
    peak_memory_bp: o.resources.peak_memory_bp,
    mean_memory_bp: o.resources.mean_memory_bp,
  };
}
function reading(scenario: number, entry: TrialEntry) {
  const capture = (s: Comparison["ingress"]) => ({
    sha256: s.sha256,
    records: s.records,
    comparable: s.comparable,
  });
  return {
    scenario,
    compared_at: entry.compared_at,
    ingress: capture(entry.ingress),
    egress: capture(entry.egress),
    matched: entry.matched,
    observations: entry.observations ? observations(entry.observations) : null,
  };
}
export function sampleOf(row: Reading) {
  return sampleCatalog.find(
    (s) => s.ingress.sha256 === row.ingress.sha256 && s.egress.sha256 === row.egress.sha256,
  );
}
export function append(project: Project, index: number, entry: TrialEntry): Project {
  const target = project.scenarios[index];
  check(
    target &&
      sameSettings(target, { range: entry.range, limits: entry.observations?.limits ?? null }),
  );
  const next = { ...project, records: [...project.records, reading(index, entry)] };
  validate(next);
  return next;
}
export function createProject(name: string): Project {
  if (!validName(name)) throw Error("NAME");
  return { name, scenarios: [], records: [] };
}

// Corruption detection, not a signature or approval. Never trust arbitrary fields from a file.
function check(value: unknown): asserts value {
  if (!value) throw Error("INVALID");
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
  );
}
function integer(value: number, max: number) {
  check(Number.isSafeInteger(value) && !Object.is(value, -0) && value >= 0 && value <= max);
}
function hash(value: string) {
  check(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
}
function validateReading(record: Reading, scenarios: Scenario[]) {
  exact(record, ["scenario", "compared_at", "ingress", "egress", "matched", "observations"]);
  integer(record.scenario, scenarios.length - 1);
  check(
    typeof record.compared_at === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.compared_at) &&
      new Date(record.compared_at).toISOString() === record.compared_at,
  );
  for (const side of [record.ingress, record.egress]) {
    exact(side, ["sha256", "records", "comparable"]);
    hash(side.sha256);
    integer(side.records, recordLimit);
    integer(side.comparable, side.records);
  }
  integer(record.matched, Math.min(record.ingress.comparable, record.egress.comparable));
  const sample = sampleOf(record);
  if (sample)
    check(
      record.ingress.records === sample.ingress.packet_count &&
        record.egress.records === sample.egress.packet_count &&
        record.ingress.comparable === record.ingress.records &&
        record.egress.comparable === record.egress.records &&
        record.matched === record.egress.comparable,
    );
  if (record.ingress.sha256 === record.egress.sha256)
    check(
      record.ingress.records === record.egress.records &&
        record.ingress.comparable === record.egress.comparable &&
        record.matched === record.ingress.comparable,
    );
  const limits = scenarios[record.scenario].limits,
    o = record.observations;
  if (!limits) {
    check(o === null);
    return;
  }
  check(o && record.ingress.comparable > 0);
  exact(o, [
    "provenance",
    "start_ms",
    "end_ms",
    "events",
    "service",
    "resources",
    "detections",
    "first_detection_ms",
    "successes",
    "p95_ms",
    "peak_cpu_bp",
    "mean_cpu_bp",
    "peak_memory_bp",
    "mean_memory_bp",
  ]);
  check(o.provenance === "UNVERIFIED" || (o.provenance === "SYNTHETIC" && sample));
  integer(o.start_ms, 4294967295999);
  integer(o.end_ms - limits.tail_ms, 4294967295999);
  check(typeof o.end_ms === "number" && o.start_ms + limits.tail_ms <= o.end_ms);
  for (const source of [o.events, o.service, o.resources]) {
    exact(source, ["sha256", "included", "excluded"]);
    integer(source.included, 10000);
    integer(source.excluded, 10000 - source.included);
    if (source.sha256 === null) check(!source.included && !source.excluded);
    else hash(source.sha256);
  }
  check(o.events.sha256 || o.service.sha256 || o.resources.sha256);
  const slots = o.end_ms - o.start_ms + 1;
  check(o.service.included <= slots && o.resources.included <= slots);
  integer(o.detections, o.events.included);
  integer(o.successes, o.service.included);
  check(o.events.included - o.detections <= slots);
  if (o.detections) integer(o.first_detection_ms!, slots - o.detections);
  else check(o.first_detection_ms === null);
  if (o.successes) integer(o.p95_ms!, 3600000);
  else check(o.p95_ms === null);
  for (const [peak, mean] of [
    [o.peak_cpu_bp, o.mean_cpu_bp],
    [o.peak_memory_bp, o.mean_memory_bp],
  ]) {
    if (o.resources.included) {
      integer(peak!, 10000);
      integer(mean!, peak!);
      check(mean! >= Math.floor(peak! / o.resources.included));
    } else check(peak === null && mean === null);
  }
}
function validate(project: Project) {
  const keys = ["name", "scenarios", "records"];
  if (Object.hasOwn(project, "selected")) keys.push("selected");
  exact(project, keys);
  check(validName(project.name));
  check(
    Array.isArray(project.scenarios) &&
      project.scenarios.length <= maxScenarios &&
      Array.isArray(project.records) &&
      project.records.length <= maxRecords,
  );
  if (Object.hasOwn(project, "selected")) integer(project.selected!, project.scenarios.length - 1);
  const seen = new Map<string, number>();
  for (const scenario of project.scenarios) {
    const linked = Object.hasOwn(scenario, "server");
    exact(scenario, ["name", "version", "range", "limits", ...(linked ? ["server"] : [])]);
    if (linked) {
      const link = scenario.server;
      check(link);
      exact(link, ["id", "version", "digest"]);
      check(uuid(link.id));
      integer(link.version, 10);
      check(link.version > 0);
      hash(link.digest);
    }
    check(validName(scenario.name) && scenario.version === (seen.get(scenario.name) ?? 0) + 1);
    seen.set(scenario.name, scenario.version);
    exact(scenario.range, ["minimum", "maximum"]);
    check(validRange(scenario.range));
    if (scenario.limits !== null) {
      exact(scenario.limits, limitKeys);
      check(validLimits(scenario.limits));
    }
  }
  for (const item of project.records) validateReading(item, project.scenarios);
}
const kind = "offline_trial_project_v1";
export async function encodeProject(project: Project) {
  validate(project);
  const raw = canonical({ kind, project, sha256: await digest(project) });
  check(utf8Length(raw) <= projectBytes);
  return raw;
}
export async function decodeProject(raw: string) {
  check(typeof raw === "string" && raw.length <= projectBytes && utf8Length(raw) <= projectBytes);
  const value = parseJSON(raw);
  exact(value, ["kind", "project", "sha256"]);
  check(value.kind === kind);
  const project = value.project as Project;
  validate(project);
  check((await digest(project)) === value.sha256);
  return replayExamples(project);
}
export async function checkedProject(project: Project) {
  validate(project);
  return replayExamples(project);
}
async function replayExamples(project: Project) {
  // The three hash-pinned v1 sample pairs share this fixed ingress clock. Unlike
  // personal data, their example observations can be replayed without raw files.
  const verified = new Map<string, string>();
  for (const row of project.records) {
    const sample = sampleOf(row);
    if (!sample || !row.observations) continue;
    const limits = project.scenarios[row.scenario].limits!;
    const start = 1700000000000,
      end = start + 9;
    check(row.observations.start_ms === start && row.observations.end_ms === end + limits.tail_ms);
    if (row.observations.provenance !== "SYNTHETIC") continue;
    const key = `${sample.sample_id}/${limits.tail_ms}`;
    if (!verified.has(key)) {
      const basis = {
        sample_id: sample.sample_id,
        ingress: {
          comparable: row.ingress.comparable,
          timestamps_ordered: true,
          first_timestamp_ns: `${start}000000`,
          last_timestamp_ns: `${end}000000`,
        },
      };
      verified.set(key, canonical(observations(await collect(basis, limits, "example"))));
    }
    check(verified.get(key) === canonical(row.observations));
  }
  return project;
}
